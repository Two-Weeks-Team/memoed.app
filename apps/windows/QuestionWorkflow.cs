using System.Text;
using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal sealed record QuestionEvidence(string Access, string Card, JsonObject Version, JsonObject Record, string Quote)
{
    internal string Id => QuestionWire.Text(Version, "sourceId");
    internal long Revision => (long)Version["rowRevision"]!;
    internal JsonObject Reference() => new() { ["originalId"] = Id, ["revision"] = Revision };
    internal JsonObject Pointer() => new() { ["access"] = Access, ["card"] = Card, ["version"] = Version.DeepClone() };
}

internal sealed record QuestionResult(string RunId, string Input, string Status, string? Answer,
    IReadOnlyList<QuestionEvidence> Citations, QuestionEvidence? Selection = null);

internal sealed class QuestionWorkflow(QuestionHost host, Func<string, IQuestionJournalRow> rows,
    Func<string, string, QuestionEvidence?> resolve, Func<long> clock, string localOwnerBinding)
{
    private const long RunWindow = 90_000;
    // Snapshot observedAtMs is stamped by the authority server's clock, but this workflow, MemoedRuntime and
    // Core compare it with the local PC clock and accept no future value. The server already tolerates 5 s of
    // requester clock difference (server/src/authority.mjs:5, WINDOWS_QUESTION_MAX_MS), and Android accepts the
    // same bound before moving the value to local now (AndroidVoiceAuthority.kt MAX_SERVER_AHEAD_MS,
    // M103QuestionAuthority.kt). Only a value at most this far ahead is moved to now, and only on a copy.
    private const long MaxServerAheadMs = 5_000;
    // Version label of the scope digest. @2 adds the registration fingerprint; rows written without it cannot prove
    // which registration approved them and are not resumed.
    private const string ScopeLabel = "memoed-windows-question-scope@2";
    private QuestionHost Host => host;
    private long Now() => clock();
    private MemoedRuntime? active;
    private Attempt? attempt;

    private sealed record Attempt(string Run, string? SourceId, CancellationTokenSource Lifetime)
    {
        internal bool Corrected;
        internal Task<QuestionRevocation>? Revocation;
    }

    internal async Task<QuestionResult> Ask(string input, string locale, IReadOnlyList<QuestionEvidence> selected, CancellationToken token = default)
    {
        if (active is not null || attempt is not null) throw new InvalidOperationException("QUESTION_BUSY");
        if (string.IsNullOrWhiteSpace(input) || Encoding.UTF8.GetByteCount(input) > 1024 || input.Contains('\0') || selected.Count > 1)
            throw new InvalidDataException("QUESTION_INPUT");
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(token);
        string run = Guid.NewGuid().ToString("N");
        var currentAttempt = new Attempt(run, selected.SingleOrDefault()?.Id, lifetime);
        attempt = currentAttempt;
        var ct = lifetime.Token;
        try
        {
            long now = clock();
            long deadline = now + RunWindow;
            var versions = new JsonArray(selected.Select(item => item.Version.DeepClone()).ToArray());
            var pointers = new JsonArray(selected.Select(item => item.Pointer()).ToArray());
            bool Current() => CurrentEvidence(pointers).Count == pointers.Count;
            if (!Current()) throw new InvalidOperationException("QUESTION_SOURCE_CHANGED");
            string digest = ScopeDigest(run, input, versions);
            var lease = await host.Open(run, digest, versions, deadline, clock, ct);
            if (clock() >= deadline) throw new InvalidOperationException("QUESTION_EXPIRED");
            var snapshot = await host.Snapshot(run, ct);
            var scope = new JsonObject { ["digest"] = digest, ["cloudAi"] = true, ["sync"] = false, ["share"] = false,
                ["sourceVersions"] = versions, ["sources"] = new JsonArray(selected.Select(item => item.Reference()).ToArray()),
                ["epoch"] = snapshot["epoch"]!.DeepClone(), ["sourceRevision"] = snapshot["sourceRevision"]!.DeepClone(),
                ["serverSequence"] = snapshot["serverSequence"]!.DeepClone() };
            var spec = new JsonObject { ["runId"] = run, ["requestKey"] = run, ["ownerId"] = host.Owner, ["kind"] = "text_goal",
                ["locale"] = locale == "ko" ? "ko" : "en", ["nowMs"] = now, ["deadlineMs"] = deadline, ["stopAtMs"] = deadline,
                ["inputRef"] = run, ["inputText"] = input, ["scope"] = scope, ["lease"] = lease,
                ["records"] = new JsonArray(selected.Select(item => {
                    var record = item.Record.DeepClone().AsObject();
                    record.Remove("content");
                    return record;
                }).ToArray()) };
            ct.ThrowIfCancellationRequested();
            long checkedAt = clock();
            if (!Allowed(spec, LocalView(snapshot, checkedAt), checkedAt) || (long)lease["expiresAtMs"]! <= clock() || !Current())
                throw new InvalidOperationException("QUESTION_AUTHORITY_UNAVAILABLE");
            var journal = new QuestionJournal(run, rows(run), pointers.ToJsonString());
            var ports = new Ports(this, spec, pointers, ct);
            var runtime = new MemoedRuntime(MemoedCore.ProcessText, ports, journal, clock);
            await runtime.StartAsync(spec.ToJsonString(), host.Configuration().ToJsonString());
            active = runtime;
            if (ct.IsCancellationRequested)
            {
                await runtime.CancelAsync();
                return Stopped();
            }
            await runtime.RunAsync();
            if (ct.IsCancellationRequested) return Stopped();
            var result = await Result(spec, pointers, runtime, false);
            return ct.IsCancellationRequested ? Stopped() : result;
        }
        catch (Exception) when (currentAttempt.Corrected) { return Stopped(); }
        finally
        {
            active = null;
            attempt = null;
        }

        QuestionResult Stopped() => new(run, input, currentAttempt.Corrected ? "source_corrected" : "cancelled", null, []);
    }

    // Invoked before a local correction can commit, including during the first approval.
    internal Task<QuestionRevocation>? FenceCorrection(string sourceId)
    {
        if (attempt is not { } pending || pending.SourceId != sourceId) return null;
        pending.Corrected = true;
        pending.Lifetime.Cancel(); // Also starts the existing nonce cancel in the bridge.
        return pending.Revocation ??= host.RevokeAfterCorrection(pending.Run);
    }

    internal async Task Cancel()
    {
        if (attempt?.Lifetime is not { } pending || pending.IsCancellationRequested) return;
        pending.Cancel();
        if (active is { } runtime) await runtime.CancelAsync();
    }

    internal async Task<(JsonObject Spec, JsonArray Pointers)> Read(string run)
    {
        var journal = new QuestionJournal(run, rows(run));
        var saved = JsonNode.Parse(await journal.LoadAsync(run) ?? throw new InvalidOperationException("QUESTION_MISSING"))!;
        return (saved["state"]!["spec"]!.AsObject(), JsonNode.Parse(journal.Evidence())!.AsArray());
    }

    internal async Task<QuestionResult> Restore(string run)
    {
        if (attempt is not null) throw new InvalidOperationException("QUESTION_BUSY");
        var (spec, pointers) = await Read(run);
        // Checked before the runtime or the gateway is touched: a run approved under another registration (or a row
        // without the registration binding) sends no request to the current destination and restores nothing.
        if ((string?)spec["ownerId"] != host.Owner) return new(run, "", "invalidated", null, []);
        if (!BoundToRegistration(spec, run)) return new(run, (string?)spec["inputText"] ?? "", "invalidated", null, []);
        var journal = new QuestionJournal(run, rows(run));
        var runtime = new MemoedRuntime(MemoedCore.ProcessText, new Ports(this, spec, pointers, CancellationToken.None), journal, clock);
        await runtime.RestoreAsync(run);
        // Restore is a read of durable state. It cannot repeat an interrupted SDK or reservation.
        return await Result(spec, pointers, runtime, true);
    }

    private string ScopeDigest(string run, string input, JsonNode versions) => QuestionWire.Hash(new JsonArray(
        ScopeLabel, host.Owner, host.Registration, localOwnerBinding, run, QuestionWire.HashText(input), versions.DeepClone()));

    private bool BoundToRegistration(JsonObject spec, string run)
    {
        try
        {
            return (string?)spec["runId"] == run && spec["scope"]?["sourceVersions"] is JsonArray versions
                && (string?)spec["scope"]!["digest"] == ScopeDigest(run, QuestionWire.Text(spec, "inputText"), versions);
        }
        catch (Exception error) when (error is InvalidDataException or InvalidOperationException) { return false; }
    }

    private async Task<QuestionResult> Result(JsonObject spec, JsonArray pointers, MemoedRuntime runtime, bool restored)
    {
        var view = JsonNode.Parse(await runtime.ViewAsync() ?? "{}")!;
        string status = (string?)view["status"] ?? "failed";
        string run = QuestionWire.Text(spec, "runId");
        string input = QuestionWire.Text(spec, "inputText");
        if (view["artifact"]?["answer"] is not JsonObject answer)
        {
            if (status is "awaiting_authority" or "awaiting_input_measurement" or "awaiting_reservation" or "in_flight" or "awaiting_host")
                status = restored ? "interrupted" : "failed";
            return new(run, input, status, null, []);
        }
        try
        {
            var live = await host.Snapshot(run, CancellationToken.None);
            long checkedAt = clock();
            if (!Allowed(spec, LocalView(live, checkedAt), checkedAt)) return new(run, input, "invalidated", null, []);
            var current = CurrentEvidence(pointers);
            var refs = answer["sources"]!.AsArray();
            var cited = refs.Select(reference => current.SingleOrDefault(item => JsonNode.DeepEquals(item.Reference(), reference))).ToArray();
            if (cited.Any(item => item is null) || current.Count != pointers.Count) return new(run, input, "invalidated", null, []);
            var checkedLines = view["artifact"]?["explanations"] as JsonArray ?? [];
            var lines = checkedLines.Where(line => cited.Any(item => JsonNode.DeepEquals(item?.Reference(), line?["source"])))
                .Select(line => QuestionWire.Text(line!, "body"));
            return new(run, input, status, string.Join("\n\n", new[] { QuestionWire.Text(answer, "message") }.Concat(lines)),
                cited.Select(item => item!).ToArray(), current.SingleOrDefault());
        }
        catch (Exception) { return new(run, input, "invalidated", null, []); }
    }

    private List<QuestionEvidence> CurrentEvidence(JsonArray pointers)
    {
        var evidence = new List<QuestionEvidence>();
        foreach (var pointer in pointers)
        {
            var item = resolve(QuestionWire.Text(pointer!, "access"), QuestionWire.Text(pointer!, "card"));
            if (item is not null && JsonNode.DeepEquals(item.Version, pointer!["version"])) evidence.Add(item);
        }
        return evidence;
    }

    // Returns a copy for local checks and Core; the server snapshot itself is never changed. The past freshness
    // limits stay with Allowed and Core. A missing, malformed or too-far-future value is copied unchanged, so
    // the existing Allowed and Core checks still reject it.
    private static JsonObject LocalView(JsonObject snapshot, long now)
    {
        var copy = snapshot.DeepClone().AsObject();
        if (ObservedAt(snapshot) is { } observed && observed > now && observed - now <= MaxServerAheadMs)
            copy["observedAtMs"] = now;
        return copy;
    }

    private static long? ObservedAt(JsonObject authority)
    {
        try { return authority["observedAtMs"] is JsonValue value ? value.GetValue<long>() : null; }
        catch (Exception error) when (error is InvalidOperationException or FormatException or OverflowException) { return null; }
    }

    private static bool Allowed(JsonObject spec, JsonObject authority, long now)
    {
        var scope = spec["scope"]!;
        return (string?)authority["ownerId"] == (string?)spec["ownerId"]
            && (string?)authority["scopeDigest"] == (string?)scope["digest"]
            && (bool?)authority["cloudAi"] == true && (bool?)authority["deleted"] == false
            && (bool?)authority["sync"] == false && (bool?)authority["share"] == false
            && ObservedAt(authority) is { } observed && observed >= now - 5_000 && observed <= now
            && JsonNode.DeepEquals(authority["leaseGeneration"], spec["lease"]?["generation"])
            && new[] { "epoch", "sourceRevision", "sourceVersions", "serverSequence" }.All(field => JsonNode.DeepEquals(authority[field], scope[field]));
    }

    private sealed class Ports(QuestionWorkflow workflow, JsonObject spec, JsonArray pointers, CancellationToken lifetime) : IMemoedPorts
    {
        private string Run => QuestionWire.Text(spec, "runId");

        public async Task<string> AuthorityAsync()
        {
            // MemoedRuntime reads nowMs from the same clock after this returns, so a corrected value is not ahead of
            // Core's now unless the wall clock steps back in between, which Core then rejects (fails closed).
            var snapshot = LocalView(await workflow.Host.Snapshot(Run, CancellationToken.None), workflow.Now());
            if (workflow.CurrentEvidence(pointers).Count != pointers.Count) snapshot["deleted"] = true;
            return snapshot.ToJsonString();
        }

        private async Task Confirm(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            long deadline = Math.Min((long)spec["deadlineMs"]!, (long)spec["lease"]!["expiresAtMs"]!);
            if (workflow.Now() >= deadline) throw new InvalidOperationException("QUESTION_EXPIRED");
            var snapshot = await workflow.Host.Snapshot(Run, token);
            long now = workflow.Now();
            if (now >= deadline || !Allowed(spec, LocalView(snapshot, now), now) || workflow.CurrentEvidence(pointers).Count != pointers.Count)
                throw new InvalidOperationException("QUESTION_AUTHORITY_UNAVAILABLE");
            token.ThrowIfCancellationRequested();
        }

        public async Task<string> ExecuteAsync(string wire, CancellationToken token, MemoedExecutionContext context)
        {
            var effect = JsonNode.Parse(wire)!.AsObject();
            string kind = QuestionWire.Text(effect, "kind");
            if (kind == "refresh_authority") return QuestionWire.Event(effect, "authority_refreshed").ToJsonString();
            if (kind == "cancel_operation") return QuestionWire.Event(effect, "cleanup_finished", ("success", true)).ToJsonString();
            if (kind == "release_reservation") return (await workflow.Host.Release(spec, effect)).ToJsonString();

            using var bound = CancellationTokenSource.CreateLinkedTokenSource(token, lifetime);
            await Confirm(bound.Token);
            JsonObject outcome;
            switch (kind)
            {
                case "measure_input":
                case "invoke_sdk":
                    outcome = await workflow.Host.Transfer(spec, effect, () => Confirm(bound.Token), bound.Token);
                    break;
                case "reserve_attempts":
                    outcome = await workflow.Host.Reserve(spec, effect, bound.Token);
                    break;
                case "read_tool":
                    var records = new JsonArray();
                    var verified = workflow.CurrentEvidence(pointers);
                    foreach (var reference in effect["command"]!["sources"]!.AsArray())
                    {
                        var match = verified.SingleOrDefault(item => JsonNode.DeepEquals(item.Reference(), reference));
                        if (match is null) throw new InvalidOperationException("QUESTION_UNSCOPED_SOURCE");
                        records.Add(match.Record.DeepClone());
                    }
                    outcome = QuestionWire.Event(effect, "host_completed", ("success", true), ("records", records), ("receiptId", QuestionWire.Hash(effect)));
                    break;
                case "commit_artifact":
                    // The same protected journal already contains the pending artifact.
                    outcome = QuestionWire.Event(effect, "host_completed", ("success", true), ("records", new JsonArray()), ("receiptId", QuestionWire.Hash(effect)));
                    break;
                default: throw new InvalidOperationException("QUESTION_UNSUPPORTED_EFFECT");
            }
            return outcome.ToJsonString();
        }
    }
}
