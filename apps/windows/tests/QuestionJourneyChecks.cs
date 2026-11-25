using System.Buffers.Binary;
using System.Text.Json.Nodes;
using Memoed.Store;
using Memoed.Windows;

internal static class QuestionJourneyChecks
{
    private const string Input = "Find the saved harbor note.";
    private const string Quote = "The harbor opens at sunrise.";

    internal static async Task<JsonObject> RunAsync()
    {
        CheckMicrophoneStartGate();
        using var context = new Scenario();
        var result = await context.Workflow().Ask(Input, "en", [context.Evidence]);
        var diagnostic = JsonNode.Parse(context.Row.Read() ?? "{}")!;
        Ensure(result.Status == "completed" && !string.IsNullOrWhiteSpace(result.Answer),
            $"completed answer expected: {diagnostic["snapshot"]?["view"]} with {context.Gateway.Calls}, {diagnostic["outcomes"]}");
        Ensure(result.Citations is [var citation] && citation.Id == context.Evidence.Id && citation.Quote == "harbor", "verified citation");
        Ensure(context.Gateway.Calls == "measure_input:plan,reserve:plan,invoke_sdk:plan" && result.Answer!.Contains(Quote),
            "Core SDK ordering and checked evidence rendering: " + context.Gateway.Calls);
        var saved = await context.Workflow(reopen: true).Restore(result.RunId);
        Ensure(saved.Answer == result.Answer && saved.Citations.Count == 1 && context.Gateway.Relayed == 2, "reopen completed journal without dispatch");
        await CheckReplacementRegistration(context, result.RunId);
        context.Current = false;
        var stale = await context.Workflow().Restore(result.RunId);
        Ensure(stale.Answer is null && stale.Citations.Count == 0 && context.Gateway.Relayed == 2, "hide answer after source changes");

        using var ungrounded = new Scenario();
        var noSources = await ungrounded.Workflow().Ask(Input, "en", []);
        Ensure(noSources.Answer is not null && noSources.Citations.Count == 0,
            "question without sources reports insufficient evidence");
        Ensure(ungrounded.Gateway.Calls.StartsWith("measure_input:plan,reserve:plan,invoke_sdk:plan,", StringComparison.Ordinal)
            && ungrounded.Gateway.Calls.EndsWith("reserve:explain,invoke_sdk:explain", StringComparison.Ordinal),
            "Core emits supported explain stages without a literal packet: " + ungrounded.Gateway.Calls);

        using var revoked = new Scenario();
        revoked.Gateway.OnRelay = count => { if (count == 2) revoked.Gateway.Revoked = true; };
        var refused = await revoked.Workflow().Ask(Input, "en", [revoked.Evidence]);
        Ensure(refused.Answer is null && revoked.Gateway.Relayed == 2, "revocation forbids further calls");

        using var edited = new Scenario();
        edited.Gateway.OnRelay = _ => edited.Current = false;
        var changedScope = await edited.Workflow().Ask(Input, "en", [edited.Evidence]);
        Ensure(changedScope.Answer is null && edited.Gateway.Relayed == 1 && edited.Gateway.Reserved == 0, "source change fences further effects");

        using var expired = new Scenario();
        expired.Gateway.OnVerify = step => { if (step == "question_verify_measurement") expired.Gateway.Now = expired.Gateway.Deadline; };
        var timedOut = await expired.Workflow().Ask(Input, "en", [expired.Evidence]);
        Ensure(timedOut.Answer is null && expired.Gateway.Relayed == 1 && expired.Gateway.Reserved == 0, "deadline fences reserve and invoke");

        using var interrupted = new Scenario();
        interrupted.Row.ThrowOnInvokeOutcome = true;
        try
        {
            await interrupted.Workflow().Ask(Input, "en", [interrupted.Evidence]);
            throw new InvalidOperationException("missing interrupted write");
        }
        catch (IOException) { }
        var recovered = await interrupted.Workflow(reopen: true).Restore(interrupted.Gateway.Run);
        Ensure(recovered.Status == "interrupted" && recovered.Answer is null && interrupted.Gateway.Relayed == 2,
            "restart preserves interrupted claim and input without dispatch");
        Ensure(recovered.Input == Input, "input available after restart");

        using var cancelled = new Scenario();
        var waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        cancelled.Gateway.Block = waiting;
        var runner = cancelled.Workflow();
        var inFlight = runner.Ask(Input, "en", [cancelled.Evidence]);
        await waiting.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await runner.Cancel();
        var stopped = await inFlight;
        Ensure(stopped.Status == "cancelled" && stopped.Answer is null && cancelled.Gateway.Relayed == 1, "cancel suppresses in-flight result and future effects");
        await cancelled.Workflow().Restore(cancelled.Gateway.Run);
        Ensure(cancelled.Gateway.Relayed == 1, "cancelled journal never re-dispatches on reopen");

        await CheckLocalCorrection();
        await CheckServerClockSkew();

        using var badReceipt = new Scenario();
        badReceipt.Gateway.Tamper = true;
        var denied = await badReceipt.Workflow().Ask(Input, "en", [badReceipt.Evidence]);
        Ensure(denied.Answer is null && badReceipt.Gateway.Relayed == 1 && badReceipt.Gateway.Reserved == 0, "receipt mismatch stops after measurement");

        var external = Scenario.Settings();
        var registered = QuestionRegistration.ReadRegistered(external.ToJsonString());
        int opened = 0, credentialSent = 0;
        void Dispatch(JsonObject account)
        {
            var credentials = registered.ReadBoundCredential(account, 1000);
            opened++;
            if (credentials.Auth == "synthetic-auth" && credentials.AppCheck == "synthetic-app-check") credentialSent++;
        }
        external["auth"] = "synthetic-auth";
        external["appCheck"] = "synthetic-app-check";
        external["expiresAtMs"] = 2000L;
        var evil = external.DeepClone().AsObject();
        evil["authority"] = "https://elsewhere.test/v0/authority";
        evil["chrome"] = "https://elsewhere.test/companion";
        Reject(() => Dispatch(evil), "matching untrusted URLs cannot override the local registration");
        evil = external.DeepClone().AsObject();
        evil["workspaceId"] = "other-workspace";
        Reject(() => Dispatch(evil), "mismatched workspace");
        evil = external.DeepClone().AsObject();
        evil["expiresAtMs"] = 1000L;
        Reject(() => Dispatch(evil), "expired binding");
        Ensure(opened == 0 && credentialSent == 0, "wrong route receives zero launches and credentials");
        Dispatch(external);
        Ensure(opened == 1 && credentialSent == 1, "registered account binding control");

        foreach (byte[] original in new[] { System.Text.Encoding.UTF8.GetBytes(Quote), new byte[] { 255, 216, 255, 217 }, "RIFFsyntheticWAVE"u8.ToArray() })
        {
            string digest = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(original));
            Ensure(ReferenceEquals(original, OriginalIntegrity.Verify(original, digest)), "matching original released");
            var changed = original.ToArray();
            changed[0] ^= 1;
            Reject(() => OriginalIntegrity.Verify(changed, digest), "changed original rejected");
            Ensure(changed.All(item => item == 0), "rejected bytes wiped");
        }

        await Task.Run(() => {
            using var samples = new PcmCapture(10, 120);
            byte[] burst = new byte[64_000];
            for (int attempt = 0; attempt < 100; attempt++) samples.Append(burst, 129, false);
            Ensure(samples.Count == 3_840_000, "PCM pressure bounded to two minutes");
            Ensure(samples.Append(burst, 130, false) == 0, "equal deadline cannot admit samples");
            byte[] wave = samples.Finish();
            Ensure(wave.Length == 3_840_044 && BinaryPrimitives.ReadInt32LittleEndian(wave.AsSpan(40)) == 3_840_000, "WAV has bounded data length");
            using var stoppedBuffer = new PcmCapture(10, 120);
            Ensure(stoppedBuffer.Append(burst, 111, true) == 0 && stoppedBuffer.Append(burst, 200, false) == 0
                && stoppedBuffer.Count == 0, "stop and UI delay admit no samples");
        });
        Console.WriteLine("14 Windows question and review scenario groups passed");
        Console.WriteLine("Scoped Core host calls: " + context.Gateway.Calls);
        Console.WriteLine("Unscoped Core host calls: " + ungrounded.Gateway.Calls);
        return context.Gateway.ScopeApproval ?? throw new InvalidOperationException("Expected product question approval body");
    }

    // A run approved under one registration must not send any control, verify or relay request to a replaced
    // registration on restore, and an answer restored there must stay hidden. A stored scope digest that does not
    // bind the current registration (including rows written before the binding existed) is treated the same way.
    private static async Task CheckReplacementRegistration(Scenario context, string run)
    {
        var replacements = new (string Name, Action<JsonObject> Change)[] {
            ("destination", settings => {
                settings["authority"] = "https://replacement.memoed.test/v0/authority";
                settings["chrome"] = "https://replacement.memoed.test/companion";
            }),
            ("workspace", settings => settings["workspaceId"] = "workspace-replacement"),
            ("requester", settings => settings["requesterId"] = "requester-replacement"),
            ("session", settings => settings["requesterSessionId"] = "requester-session-replacement"),
            ("policy", settings => settings["plan"] = new JsonObject { ["id"] = "plan-policy", ["digest"] = new string('c', 64) }),
            ("model profile", settings => settings["modelProfile"]!["configDigest"] = "synthetic-config-replacement"),
        };
        var (approved, _) = await context.Workflow(reopen: true).Read(run);
        var approvedScope = approved["scope"]!;
        foreach (var (name, change) in replacements)
        {
            var settings = Scenario.Settings();
            change(settings);
            // The replacement destination is assumed to know the earlier run: it answers snapshots with the approved
            // scope, so only the registration binding (not a server mismatch) can keep the answer hidden.
            var replacement = new FakeGateway { Now = context.Gateway.Now };
            replacement.Preload((string)approvedScope["digest"]!, approvedScope["sourceVersions"]!);
            var restored = await context.Workflow(settings, replacement, reopen: true).Restore(run);
            Ensure(replacement.Requests == 0,
                $"A replacement registration ({name}) must receive no old question requests; got {replacement.Requests}");
            Ensure(restored.Status == "invalidated" && restored.Answer is null && restored.Citations.Count == 0 && restored.Input == Input,
                $"A replacement registration ({name}) must not restore the earlier answer: {restored.Status}");
        }

        var reordered = new JsonObject();
        foreach (var pair in Scenario.Settings().Reverse()) reordered[pair.Key] = pair.Value!.DeepClone();
        int reorderedBefore = context.Gateway.Requests;
        var sameRegistration = await context.Workflow(reordered, context.Gateway, reopen: true).Restore(run);
        Ensure(sameRegistration.Status == "completed" && sameRegistration.Answer is not null && context.Gateway.Requests > reorderedBefore,
            "the same registration written in another key order still restores its answer");

        int before = context.Gateway.Requests;
        var same = await context.Workflow(reopen: true).Restore(run);
        Ensure(same.Status == "completed" && same.Answer is not null && context.Gateway.Requests > before,
            "the unchanged registration still restores its own answer");

        string saved = context.Row.Read() ?? throw new InvalidOperationException("missing saved question row");
        var (spec, _) = await context.Workflow(reopen: true).Read(run);
        string digest = (string)spec["scope"]!["digest"]!;
        var legacyVersions = spec["scope"]!["sourceVersions"]!.DeepClone();
        string legacy = QuestionWire.Hash(new JsonArray("owner-synthetic", "protected-test-owner:1", run,
            QuestionWire.HashText((string)spec["inputText"]!), legacyVersions));
        Ensure(legacy != digest && saved.Contains(digest, StringComparison.Ordinal), "saved row carries the bound scope digest");
        File.WriteAllText(context.RowPath, saved.Replace(digest, legacy, StringComparison.Ordinal));
        try
        {
            before = context.Gateway.Requests;
            var unbound = await context.Workflow(reopen: true).Restore(run);
            Ensure(context.Gateway.Requests == before && unbound.Status == "invalidated" && unbound.Answer is null,
                $"a row without the registration binding restores nothing and sends nothing: {unbound.Status}");
        }
        finally { File.WriteAllText(context.RowPath, saved); }
    }

    private static void CheckMicrophoneStartGate()
    {
        var gate = new MicrophoneStartGate();
        int opened = 0, started = 0;
        gate.SetLocked(true);
        Ensure(gate.TryRegister() is null && opened == 0, "lock before registration blocks microphone open");
        gate.SetSuspended(true);
        gate.SetLocked(false);
        Ensure(gate.TryRegister() is null, "unlock while suspended still blocks registration");
        gate.SetSuspended(false);
        using (var lease = gate.TryRegister() ?? throw new InvalidOperationException())
        {
            lease.RunNative(() => opened++);
            var beforeStart = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var worker = Task.Run(async () => {
                beforeStart.SetResult();
                await stopped.Task;
                try { lease.RunNative(() => started++); }
                catch (OperationCanceledException) { }
            });
            beforeStart.Task.GetAwaiter().GetResult();
            lease.Stop();
            stopped.SetResult();
            worker.GetAwaiter().GetResult();
            Ensure(opened == 1 && started == 0, "stop immediately before WaveStart wins");
        }
        using (var lease = gate.TryRegister() ?? throw new InvalidOperationException())
        {
            gate.SetLocked(true);
            try { lease.RunNative(() => opened++); } catch (OperationCanceledException) { }
            Ensure(opened == 1 && lease.Token.IsCancellationRequested, "registered request loses to lock before WaveOpen");
            gate.SetLocked(false);
        }
        using (var lease = gate.TryRegister() ?? throw new InvalidOperationException())
        {
            Task? stop = null;
            lease.RunNative(() => {
                stop = Task.Run(lease.Stop);
                Ensure(SpinWait.SpinUntil(() => lease.StopRequested, TimeSpan.FromSeconds(5)), "stop intent published during WaveOpen");
            });
            try { lease.RunNative(() => started++); } catch (OperationCanceledException) { }
            stop!.GetAwaiter().GetResult();
            Ensure(started == 0 && lease.Token.IsCancellationRequested, "stop waiting for native gate fences WaveStart");
        }
        using (var lease = gate.TryRegister() ?? throw new InvalidOperationException())
        {
            lease.RunNative(() => started++);
            gate.SetSuspended(true);
            Ensure(started == 1 && lease.Token.IsCancellationRequested, "suspend after start signals native stop");
        }
        gate.SetSuspended(false);
        gate.Close();
        Ensure(gate.TryRegister() is null, "exit closes capture admission");
        Console.WriteLine("7 microphone admission and start ordering cases passed");
    }

    private static async Task CheckLocalCorrection()
    {
        foreach (var remote in new[] { QuestionRevocation.NoAdmission, QuestionRevocation.Admitted, QuestionRevocation.Unconfirmed })
        {
            using var context = new Scenario();
            var workflow = context.Workflow();
            var queued = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseResult = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseRevoke = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            int revokeCalls = 0;
            string? revokedRun = null;
            context.Gateway.BeforeRelayResult = async index => {
                int holdAt = remote == QuestionRevocation.Admitted ? 2 : 1;
                if (index != holdAt) return;
                queued.TrySetResult();
                await releaseResult.Task; // Model a provider result delivered despite local cancellation.
            };
            context.Gateway.CorrectingRevoke = async (command, token) => {
                Ensure(!token.IsCancellationRequested, "correction uses independent cleanup cancellation");
                Ensure((bool?)command["windowsQuestion"] == true, "routed to the protected revoke");
                revokedRun = (string?)command["scopeId"];
                revokeCalls++;
                await releaseRevoke.Task;
                if (remote == QuestionRevocation.Unconfirmed) throw new IOException("synthetic offline revocation");
                return new JsonObject { ["revoked"] = true, ["admission"] = remote == QuestionRevocation.Admitted ? "admitted" : "none" };
            };
            Task<QuestionRevocation>? withdrawal = null;
            Task<QuestionResult> pending = workflow.Ask(Input, "en", [context.Evidence]);
            await queued.Task.WaitAsync(TimeSpan.FromSeconds(5));
            var library = new Dictionary<string, string> { [context.Evidence.Id] = Quote, ["different-note"] = "untouched reference" };
            Task Correct(string id, string text) => MemorySource.CorrectTextAsync(new JsonObject { ["kind"] = "note", ["recordedAtMs"] = 1L },
                text, 2, () => withdrawal = workflow.FenceCorrection(id), mutation => {
                    Ensure((string?)mutation["type"] == "correct_text", "normal correction mutation");
                    library[id] = (string)mutation["body"]!;
                    if (id == context.Evidence.Id) context.Current = false;
                    return Task.CompletedTask;
                });
            await Correct("different-note", "independent edit");
            Ensure(withdrawal is null && revokeCalls == 0 && context.Current, "unrelated original is not fenced");
            await Correct(context.Evidence.Id, "corrected harbor note");
            Ensure(withdrawal is { IsCompleted: false } && revokeCalls == 1 && revokedRun == context.Gateway.Run
                && library[context.Evidence.Id] == "corrected harbor note" && library["different-note"] == "independent edit",
                "local correction commits while only the exact remote withdrawal is pending");

            releaseResult.SetResult();
            var hidden = await pending.WaitAsync(TimeSpan.FromSeconds(5));
            Ensure(hidden.Status == "source_corrected" && hidden.Answer is null && hidden.Citations.Count == 0,
                "late result is withheld even while remote closure is unconfirmed");
            var persisted = JsonNode.Parse(context.Row.Read() ?? "{}")!;
            Ensure(persisted["outcomes"]!.AsObject().All(row => (string?)row.Value?["type"] != "sdk_returned"), "late invocation result not accepted into journal");
            releaseRevoke.SetResult();
            Ensure(await withdrawal!.WaitAsync(TimeSpan.FromSeconds(5)) == remote, "correction reports the actual withdrawal evidence");
        }
        Console.WriteLine("3 Windows local correction and remote withdrawal cases passed");
    }

    // Only the gateway's snapshot observedAtMs differs from the workflow clock (Gateway.Now) here. The server
    // tolerates 5 s of requester clock difference (server/src/authority.mjs:5) and Android uses the same bound.
    private static async Task CheckServerClockSkew()
    {
        int cases = 0;
        foreach (long offset in new[] { 1L, 5_000L, -5_000L })
        {
            using var skewed = new Scenario();
            skewed.Gateway.Observed = now => JsonValue.Create(now + offset);
            var answered = await skewed.Workflow().Ask(Input, "en", [skewed.Evidence]);
            Ensure(answered.Status == "completed" && answered.Answer is { } answer && answer.Contains(Quote) && answered.Citations.Count == 1
                && skewed.Gateway.Relayed == 2, $"server observation {offset:+0;-0} ms still answers: {answered.Status}, {skewed.Gateway.Calls}");
            Ensure(skewed.Gateway.Snapshots.Count > 0 && skewed.Gateway.Snapshots.All(item =>
                (long)item["observedAtMs"]! == skewed.Gateway.Now + offset && (bool?)item["deleted"] == false),
                $"server snapshots keep their original observation at {offset:+0;-0} ms");
            var reopened = await skewed.Workflow(reopen: true).Restore(answered.RunId);
            Ensure(reopened.Status == "completed" && reopened.Answer == answered.Answer && reopened.Citations.Count == 1
                && skewed.Gateway.Relayed == 2, $"completed answer restores with server observation {offset:+0;-0} ms");
            cases++;
            if (offset != 1) continue;
            skewed.Gateway.Observed = now => JsonValue.Create(now + 5_001);
            var hidden = await skewed.Workflow(reopen: true).Restore(answered.RunId);
            Ensure(hidden.Answer is null && hidden.Citations.Count == 0 && skewed.Gateway.Relayed == 2,
                "completed answer is hidden when the server observation is beyond the 5 s tolerance");
            cases++;
        }

        var refusals = new (string Name, Action<FakeGateway> Arrange)[] {
            ("+5001 ms future", gateway => gateway.Observed = now => JsonValue.Create(now + 5_001)),
            ("-5001 ms stale", gateway => gateway.Observed = now => JsonValue.Create(now - 5_001)),
            ("missing", gateway => gateway.OmitObserved = true),
            ("null", gateway => gateway.Observed = _ => null),
            ("text", gateway => gateway.Observed = now => JsonValue.Create(now.ToString(System.Globalization.CultureInfo.InvariantCulture))),
            ("fractional", gateway => gateway.Observed = now => JsonValue.Create(now + 0.5)),
        };
        foreach (var (name, arrange) in refusals)
        {
            using var refused = new Scenario();
            arrange(refused.Gateway);
            await RejectAsync(() => refused.Workflow().Ask(Input, "en", [refused.Evidence]), "QUESTION_AUTHORITY_UNAVAILABLE",
                $"{name} server observation refused");
            Ensure(refused.Gateway.Relayed == 0 && refused.Gateway.Reserved == 0, $"{name} server observation dispatches nothing");
            cases++;
        }

        using var drift = new Scenario();
        drift.Gateway.Observed = now => JsonValue.Create(now + 1);
        drift.Gateway.OnRelay = _ => drift.Gateway.Observed = now => JsonValue.Create(now + 5_001);
        var fenced = await drift.Workflow().Ask(Input, "en", [drift.Evidence]);
        Ensure(fenced.Answer is null && drift.Gateway.Relayed == 1 && drift.Gateway.Reserved == 0,
            "server observation beyond the 5 s tolerance fences further effects");
        cases++;
        Console.WriteLine($"{cases} Windows server clock skew cases passed");
    }

    private static async Task RejectAsync(Func<Task> action, string code, string issue)
    {
        try { await action(); }
        catch (InvalidOperationException error) when (error.Message == code) { return; }
        throw new InvalidOperationException(issue);
    }

    private static void Ensure(bool ok, string reason)
    {
        if (!ok) throw new InvalidOperationException(reason);
    }

    private static void Reject(Action action, string issue)
    {
        try { action(); }
        catch (Exception error) when (error is InvalidOperationException or InvalidDataException) { return; }
        throw new InvalidOperationException(issue);
    }

    private sealed class TestRow(string path, object gate) : IQuestionJournalRow
    {
        internal bool ThrowOnInvokeOutcome { get; set; }
        public string? Read() { lock (gate) return File.Exists(path) ? File.ReadAllText(path) : null; }
        public bool CompareExchange(string? expected, string next)
        {
            lock (gate)
            {
                if (expected != Read()) return false;
                if (ThrowOnInvokeOutcome && JsonNode.Parse(next)!["outcomes"]!.AsObject().Any(
                    value => (string?)value.Value?["type"] == "sdk_returned"))
                    throw new IOException("TEST_INTERRUPTED_WRITE");
                File.WriteAllText(path + ".next", next);
                File.Move(path + ".next", path, overwrite: true);
                return true;
            }
        }
    }

    private sealed class Scenario : IDisposable
    {
        private readonly DirectoryInfo directory = Directory.CreateTempSubdirectory("memoed-question-fixture-");
        private readonly object gate = new();
        private string Pathname => Path.Combine(directory.FullName, "synthetic-row.json");
        internal string RowPath => Pathname;
        internal TestRow Row { get; }
        internal FakeGateway Gateway { get; } = new();
        internal bool Current { get; set; } = true;
        internal QuestionEvidence Evidence { get; } = MakeEvidence();
        internal Scenario() => Row = new TestRow(Pathname, gate);
        internal QuestionWorkflow Workflow(bool reopen = false) => Workflow(Settings(), Gateway, reopen);
        internal QuestionWorkflow Workflow(JsonObject settings, FakeGateway gateway, bool reopen) => new(
            QuestionRegistration.ReadRegistered(settings.ToJsonString()).Host(gateway),
            _ => reopen ? new TestRow(Pathname, gate) : Row,
            (access, card) => Current && access == Evidence.Access && card == Evidence.Card ? Evidence : null,
            () => gateway.Now, "protected-test-owner:1");
        public void Dispose() => directory.Delete(recursive: true);

        internal static JsonObject Settings() => new() {
            ["authority"] = "https://verified.memoed.test/v0/authority", ["chrome"] = "https://verified.memoed.test/companion",
            ["ownerId"] = "owner-synthetic", ["workspaceId"] = "workspace-synthetic", ["requesterId"] = "requester-synthetic",
            ["requesterSessionId"] = "requester-session", ["dispatchEvidenceId"] = "synthetic-only",
            ["modelProfile"] = JsonNode.Parse("""
                {"id":"synthetic-profile","cloudModel":"gemini-3.5-flash-lite","localModel":null,"configDigest":"synthetic-config",
                "evidenceId":"synthetic-only","inputTokenLimit":4096,"outputTokenLimit":1024,"modalities":["text"],
                "features":[],"thinkingLevel":"MINIMAL","languages":["en","ko"]}
                """),
            ["plan"] = new JsonObject { ["id"] = "plan-policy", ["digest"] = new string('a', 64) },
            ["explain"] = new JsonObject { ["id"] = "explain-policy", ["digest"] = new string('b', 64) },
        };

        private static QuestionEvidence MakeEvidence()
        {
            var original = MemorySource.TextBytes(Quote);
            var source = MemorySource.Describe("local-owner", "harbor", "note", original, 1_700_000_000_000, false, Quote);
            var manifest = Core(new JsonObject { ["operation"] = "content_manifest", ["sourceKind"] = "note", ["content"] = source["content"]!.DeepClone() });
            var search = Core(new JsonObject { ["operation"] = "source_search",
                ["spec"] = new JsonObject { ["ownerId"] = "local-owner", ["sourceIds"] = new JsonArray("harbor"), ["query"] = "harbor", ["limit"] = 8 },
                ["sources"] = new JsonArray(source.DeepClone()) });
            var card = search["cards"]![0]!;
            var verify = new JsonObject { ["operation"] = "source_original_resolve", ["schemaVersion"] = 1, ["ownerId"] = "local-owner",
                ["expectedGeneration"] = 1, ["currentGeneration"] = 1, ["source"] = source.DeepClone(), ["card"] = card.DeepClone() };
            var response = JsonNode.Parse(MemoedCore.ProcessOriginal(verify.ToJsonString(), original))!;
            var opened = response["result"];
            Ensure((string?)opened?["status"] == "local" && (string?)opened?["target"]?["quote"] == "harbor",
                $"real Core verifies source anchor against original bytes: {response}");
            var changed = original.ToArray();
            changed[0] ^= 1;
            var wrong = JsonNode.Parse(MemoedCore.ProcessOriginal(verify.ToJsonString(), changed))!;
            Ensure((string?)wrong["result"]?["status"] != "local", "real Core withholds altered original bytes");
            var record = new JsonObject { ["original"] = new JsonObject { ["id"] = "harbor", ["kind"] = "note", ["capturedAt"] = "2023-11-14T22:13:20Z" },
                ["revision"] = 1, ["deleted"] = false, ["content"] = source["content"]!.DeepClone() };
            var version = new JsonObject { ["sourceId"] = "harbor", ["rowRevision"] = 1L, ["contentRevision"] = 1,
                ["contentDigest"] = manifest["contentDigest"]!.DeepClone(), ["accessEpoch"] = 1, ["tombstoneGeneration"] = 0 };
            return new QuestionEvidence("verified-access", card.ToJsonString(), version, record, "harbor");
        }
    }

    private static JsonNode Core(JsonObject command)
    {
        command["schemaVersion"] = 1;
        var response = JsonNode.Parse(MemoedCore.ProcessText(command.ToJsonString()))!;
        return (bool?)response["ok"] == true ? response["result"]! : throw new InvalidOperationException(response.ToJsonString());
    }

    private sealed class FakeGateway : IQuestionGateway
    {
        internal long Now = 1_700_000_000_000;
        internal long Deadline;
        internal string Run = "";
        internal bool Revoked, Tamper;
        internal Action<int>? OnRelay;
        internal Action<string>? OnVerify;
        internal Func<int, Task>? BeforeRelayResult;
        internal Func<JsonObject, CancellationToken, Task<JsonObject>>? CorrectingRevoke;
        internal Func<long, JsonNode?> Observed = now => JsonValue.Create(now);
        internal bool OmitObserved;
        internal readonly List<JsonObject> Snapshots = [];
        internal TaskCompletionSource? Block;
        internal int Relayed, Reserved, Requests;
        internal JsonObject? ScopeApproval;
        private string scope = "";
        private JsonNode versions = new JsonArray();
        internal void Preload(string approvedScope, JsonNode approvedVersions)
        {
            scope = approvedScope;
            versions = approvedVersions.DeepClone();
        }
        private readonly List<string> calls = [];
        internal string Calls => string.Join(",", calls);

        public Task<JsonObject> Control(JsonObject command, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Requests++;
            var operation = (string)command["operation"]!;
            if (operation == "revoke" && CorrectingRevoke is { } revoke) return revoke(command, token);
            if (operation == "register_scope") { scope = (string)command["scopeDigest"]!; versions = command["sourceVersions"]!.DeepClone(); }
            if (operation == "acquire_lease")
            {
                Run = (string)command["runId"]!;
                Deadline = (long)command["deadlineMs"]!;
                return Task.FromResult(new JsonObject { ["runId"] = Run, ["deadlineMs"] = Deadline, ["generation"] = 1L, ["expiresAtMs"] = Deadline });
            }
            if (operation == "reserve")
            {
                Reserved++;
                string id = (string)command["coreReservationId"]!;
                calls.Add((string?)command["policyId"] == "plan-policy" ? "reserve:plan" : "reserve:explain");
                return Task.FromResult(new JsonObject { ["receiptId"] = "permit-" + Reserved, ["reservationId"] = id,
                    ["expiresAtMs"] = command["permitExpiresAtMs"]!.DeepClone(), ["binding"] = command["binding"]!.DeepClone() });
            }
            if (operation == "release") return Task.FromResult(new JsonObject());
            var authority = new JsonObject { ["ownerId"] = "owner-synthetic", ["scopeDigest"] = scope, ["epoch"] = 1L, ["sourceRevision"] = 1L,
                ["serverSequence"] = 1L, ["leaseGeneration"] = 1L, ["cloudAi"] = !Revoked, ["deleted"] = Revoked, ["sync"] = false, ["share"] = false,
                ["observedAtMs"] = Observed(Now), ["sourceVersions"] = versions.DeepClone() };
            if (OmitObserved) authority.Remove("observedAtMs");
            if (operation == "snapshot") Snapshots.Add(authority);
            return Task.FromResult(authority);
        }

        public Task<JsonObject> Verify(JsonObject command, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Requests++;
            if ((string?)command["operation"] == "question_scope_ready")
            {
                Ensure(command.Select(pair => pair.Key).ToHashSet(StringComparer.Ordinal).SetEquals(
                    ["operation", "runId", "scopeDigest", "deadlineMs", "sourceVersions", "policyIds"]), "approval sends bounded control metadata");
                Ensure(command["policyIds"]?.ToJsonString() == "[\"plan-policy\",\"explain-policy\"]", "approval carries the registered policies");
                ScopeApproval = command.DeepClone().AsObject();
            }
            OnVerify?.Invoke((string)command["operation"]!);
            return Task.FromResult(new JsonObject { ["verified"] = true, ["runId"] = command["runId"]!.DeepClone(),
                ["scopeDigest"] = command["scopeDigest"]!.DeepClone(), ["effectId"] = command["effectId"]?.DeepClone() });
        }

        public async Task<JsonObject> Relay(JsonObject effect, JsonObject claim, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Requests++;
            string kind = (string)effect["kind"]!, id = (string)effect["id"]!;
            RelayClaim.ValidateTextClaim(claim, kind);
            Ensure((string?)claim["effectSha256"] == QuestionWire.Hash(effect), "claim binds actual Core effect");
            var request = effect["request"]!;
            string task = (string)request["task"]!;
            calls.Add(kind + ":" + task);
            Relayed++;
            OnRelay?.Invoke(Relayed);
            if (Block is not null) { Block.TrySetResult(); await Task.Delay(Timeout.InfiniteTimeSpan, token); }
            if (BeforeRelayResult is { } beforeResult) await beforeResult(Relayed);
            string payload = (string)request["payload"]!["sha256"]!;
            string model = (string)request["modelProfile"]!["cloudModel"]!;
            var receipt = new JsonObject { ["kind"] = kind, ["requestedMode"] = "only_in_cloud", ["selectedMode"] = "only_in_cloud",
                ["routeOrigin"] = "core_cloud_only", ["payloadSha256"] = Tamper ? new string('e', 64) : payload,
                ["modelProfileId"] = request["modelProfile"]!["id"]!.DeepClone(), ["modelConfigDigest"] = request["modelProfile"]!["configDigest"]!.DeepClone() };
            foreach (var field in new[] { "runId", "effectId", "scopeDigest", "reservationId", "leaseGeneration", "stepIndex", "epoch",
                "sourceVersions", "sdkVersion", "surface", "transportId", "task", "mode" })
                receipt[field] = request[field]!.DeepClone();
            var idempotency = new JsonObject { ["ownerId"] = "owner-synthetic", ["kind"] = kind, ["payloadSha256"] = payload };
            foreach (var field in new[] { "runId", "effectId", "stepIndex", "leaseGeneration", "reservationId" }) idempotency[field] = request[field]!.DeepClone();
            receipt["requestIdempotencyKey"] = QuestionWire.Hash(idempotency);
            JsonObject outcome;
            if (kind == "measure_input")
            {
                var measures = new JsonArray(new JsonObject { ["method"] = "firebase_cloud_count_tokens", ["payloadSha256"] = payload,
                    ["mediaSha256"] = null, ["sdkVersion"] = "13.3.0", ["modelId"] = model, ["modelConfigDigest"] = "synthetic-config",
                    ["totalTokens"] = 120, ["startedAtMs"] = Now, ["finishedAtMs"] = Now, ["completeEnvelope"] = true,
                    ["responseSha256"] = new string('a', 64) });
                receipt["measurements"] = measures.DeepClone();
                outcome = QuestionWire.Event(effect, "input_measured", ("measurements", measures));
            }
            else
            {
                string output = task == "plan"
                    ? (versions.AsArray().Count == 0 ? """{"type":"plan","steps":[]}"""
                        : """{"type":"plan","steps":[{"tool":"get_evidence","sources":[{"originalId":"harbor","revision":1}]}]}""")
                    : """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}""";
                foreach (var pair in new JsonObject { ["observedLocal"] = 0, ["observedCloud"] = 1, ["verifiedUnused"] = 0,
                    ["finishReason"] = "stop", ["provenance"] = "in_cloud" }) receipt[pair.Key] = pair.Value!.DeepClone();
                receipt["observation"] = new JsonObject { ["rawSha256"] = QuestionWire.HashText(output) };
                outcome = QuestionWire.Event(effect, "sdk_returned", ("request", request.DeepClone()), ("provenance", "in_cloud"),
                    ("observedLocal", 0), ("observedCloud", 1), ("verifiedUnused", 0), ("finishReason", "stop"), ("rawOutput", output),
                    ("observation", new JsonObject { ["sdkVersion"] = "13.3.0", ["modelId"] = model, ["startedAtMs"] = Now,
                        ["finishedAtMs"] = Now, ["traceId"] = id, ["usage"] = new JsonObject { ["inputTokens"] = 120, ["outputTokens"] = 60 },
                        ["rawSha256"] = QuestionWire.HashText(output) }));
            }
            return new JsonObject { ["status"] = "executed", ["envelope"] = outcome, ["receipt"] = receipt };
        }
    }
}
