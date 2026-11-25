using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal sealed record QuestionPolicy(string Id, string Digest);
internal enum QuestionRevocation { Unconfirmed, NoAdmission, Admitted, AdmissionUnknown }

internal interface IQuestionGateway
{
    Task<JsonObject> Control(JsonObject command, CancellationToken cancellation);
    Task<JsonObject> Verify(JsonObject command, CancellationToken cancellation);
    Task<JsonObject> Relay(JsonObject effect, JsonObject claim, CancellationToken cancellation);
}

internal sealed class QuestionHost(string owner, string workspace, string requester, JsonObject profile, string evidenceId,
    QuestionPolicy plan, QuestionPolicy explain, string registration, IQuestionGateway gateway)
{
    internal const string Transport = "chrome-document-companion-v1";
    internal string Owner => owner;
    // Fingerprint of the whole local registration (destination, workspace, requester, session, profile and policies).
    // Question scopes are bound to it so a run approved under one registration is never resumed through another.
    internal string Registration => registration;

    internal JsonObject Configuration() => new() {
        ["host"] = new JsonObject { ["platform"] = "windows", ["surface"] = "firebase_web", ["sdkVersion"] = "13.3.0",
            ["localApi"] = false, ["localReady"] = false, ["secureContext"] = true, ["userActivation"] = false,
            ["noCloudGuardVerified"] = false, ["cloudApi"] = true, ["appCheckReady"] = true, ["companionApi"] = true },
        ["mode"] = "only_in_cloud", ["localAllowed"] = false, ["transportId"] = Transport, ["modelProfile"] = profile.DeepClone(),
        ["bounds"] = new JsonArray(new JsonObject { ["mode"] = "only_in_cloud", ["maximum"] = 1, ["cloudMaximum"] = 1,
            ["evidenceId"] = evidenceId, ["configDigest"] = profile["configDigest"]!.DeepClone() }),
    };

    internal async Task<JsonObject> Open(string run, string scopeDigest, JsonArray versions, long deadline, Func<long> clock, CancellationToken token)
    {
        void BeforeDeadline()
        {
            token.ThrowIfCancellationRequested();
            if (clock() >= deadline) throw new InvalidOperationException("QUESTION_EXPIRED");
        }
        BeforeDeadline();
        var verification = await gateway.Verify(new JsonObject { ["operation"] = "question_scope_ready", ["runId"] = run, ["scopeDigest"] = scopeDigest,
            ["sourceVersions"] = versions.DeepClone(), ["deadlineMs"] = deadline, ["policyIds"] = new JsonArray(plan.Id, explain.Id) }, token);
        RequireVerified(verification, run, scopeDigest, null);
        BeforeDeadline();
        var registered = await gateway.Control(new JsonObject { ["operation"] = "register_scope", ["scopeId"] = run,
            ["scopeDigest"] = scopeDigest, ["sourceRevision"] = 1, ["cloudAi"] = true, ["sync"] = false, ["share"] = false,
            ["policyIds"] = new JsonArray(plan.Id, explain.Id), ["sourceVersions"] = versions.DeepClone() }, token);
        if ((string?)registered["ownerId"] != owner || (string?)registered["scopeDigest"] != scopeDigest
            || (bool?)registered["cloudAi"] != true || (bool?)registered["deleted"] != false) throw new InvalidOperationException();
        BeforeDeadline();
        var lease = await gateway.Control(new JsonObject { ["operation"] = "acquire_lease", ["scopeId"] = run, ["runId"] = run,
            ["requestKey"] = run, ["goalId"] = run, ["deadlineMs"] = deadline, ["workflow"] = "text_goal" }, token);
        if ((string?)lease["runId"] != run || (long?)lease["deadlineMs"] != deadline) throw new InvalidOperationException();
        return new JsonObject { ["generation"] = lease["generation"]!.DeepClone(), ["expiresAtMs"] = lease["expiresAtMs"]!.DeepClone() };
    }

    internal Task<JsonObject> Snapshot(string run, CancellationToken token) => gateway.Control(
        new JsonObject { ["operation"] = "snapshot", ["scopeId"] = run, ["runId"] = run }, token);

    internal async Task<QuestionRevocation> RevokeAfterCorrection(string run)
    {
        using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        try
        {
            var result = await gateway.Control(new JsonObject { ["operation"] = "revoke", ["scopeId"] = run,
                ["windowsQuestion"] = true, ["idempotencyKey"] = "correct:" + run }, cleanup.Token);
            if ((bool?)result["revoked"] != true) return QuestionRevocation.Unconfirmed;
            return (string?)result["admission"] switch {
                "none" => QuestionRevocation.NoAdmission,
                "admitted" => QuestionRevocation.Admitted,
                _ => QuestionRevocation.AdmissionUnknown,
            };
        }
        catch (Exception) { return QuestionRevocation.Unconfirmed; }
    }

    internal async Task<JsonObject> Reserve(JsonObject spec, JsonObject effect, CancellationToken token)
    {
        var intent = effect["intent"]!.AsObject();
        var policy = Policy(intent);
        string id = QuestionWire.Text(effect, "id");
        var binding = Binding(spec, effect, intent, QuestionWire.Text(intent, "payloadSha256"), policy);
        var permit = await gateway.Control(new JsonObject { ["operation"] = "reserve", ["idempotencyKey"] = id, ["coreReservationId"] = id,
            ["attempts"] = effect["attempts"]!.DeepClone(), ["cloudAttempts"] = effect["cloudAttempts"]!.DeepClone(),
            ["permitExpiresAtMs"] = effect["permitExpiresAtMs"]!.DeepClone(), ["policyId"] = policy.Id, ["sourceVersions"] = intent["sourceVersions"]!.DeepClone(),
            ["binding"] = binding.DeepClone() }, token);
        string receipt = QuestionWire.Text(permit, "receiptId");
        if ((string?)permit["reservationId"] != id || (long?)permit["expiresAtMs"] is not { } expiry
            || expiry > (long)effect["permitExpiresAtMs"]! || !JsonNode.DeepEquals(permit["binding"], binding)
            || !QuestionWire.IsId(receipt)) throw new InvalidOperationException("QUESTION_PERMIT_BINDING");
        return QuestionWire.Event(effect, "reservation_committed", ("receiptId", receipt));
    }

    internal async Task<JsonObject> Transfer(JsonObject spec, JsonObject effect, Func<Task> confirm, CancellationToken token)
    {
        var request = effect["request"]!.AsObject();
        string kind = QuestionWire.Text(effect, "kind");
        string id = QuestionWire.Text(effect, "id");
        string run = QuestionWire.Text(spec, "runId");
        var policy = Policy(request);
        string payload = (string)request["payload"]!["sha256"]!;
        string effectHash = QuestionWire.Hash(effect);
        JsonObject claim = kind == "measure_input"
            ? new() { ["operation"] = "claim_measurement", ["policyId"] = policy.Id, ["binding"] = Binding(spec, effect, request, payload, policy),
                ["sourceVersions"] = request["sourceVersions"]!.DeepClone() }
            : new() { ["operation"] = "claim_dispatch", ["scopeId"] = run, ["runId"] = run,
                ["effectId"] = id, ["reservationId"] = request["reservationId"]!.DeepClone(), ["receiptId"] = effect["reservationReceipt"]!.DeepClone(),
                ["payloadSha256"] = payload, ["policyDigest"] = policy.Digest };
        claim["idempotencyKey"] = id;
        claim["effectSha256"] = effectHash;
        await confirm();
        var returned = await gateway.Relay(effect, claim, token);
        var (outcome, receipt) = ValidateResult(returned, effect, request, payload);
        await confirm();
        if ((string?)outcome["type"] is "input_measured" or "sdk_returned")
        {
            // The companion's audit receipt binds the response. Only the approved
            // authority verifier can attest provider consumption to M1-03.
            var verified = await gateway.Verify(new JsonObject {
                ["operation"] = kind == "measure_input" ? "question_verify_measurement" : "question_verify_invocation",
                ["runId"] = run, ["scopeDigest"] = spec["scope"]!["digest"]!.DeepClone(), ["effectId"] = id,
                ["effectSha256"] = effectHash, ["claim"] = claim.DeepClone(), ["receiptSha256"] = QuestionWire.Hash(receipt),
            }, token);
            RequireVerified(verified, run, (string)spec["scope"]!["digest"]!, id);
        }
        await confirm();
        return outcome;
    }

    internal async Task<JsonObject> Release(JsonObject spec, JsonObject effect)
    {
        string run = QuestionWire.Text(spec, "runId");
        await gateway.Control(new JsonObject { ["operation"] = "release", ["scopeId"] = run, ["runId"] = run,
            ["idempotencyKey"] = effect["id"]!.DeepClone(), ["receiptId"] = effect["receiptId"]!.DeepClone(),
            ["reservationId"] = effect["reservationId"]!.DeepClone(), ["disposition"] = effect["disposition"]!.DeepClone() }, CancellationToken.None);
        return QuestionWire.Event(effect, "cleanup_finished", ("success", true));
    }

    private QuestionPolicy Policy(JsonObject data) => (string?)data["task"] switch {
        "plan" => plan, "explain" => explain, _ => throw new InvalidOperationException("QUESTION_TASK_BINDING"),
    };

    private JsonObject Binding(JsonObject spec, JsonObject effect, JsonObject request, string payload, QuestionPolicy policy)
    {
        string run = QuestionWire.Text(spec, "runId");
        var scope = spec["scope"]!;
        return new JsonObject { ["workspaceId"] = workspace, ["scopeId"] = run, ["requestKey"] = run, ["requesterId"] = requester,
            ["runId"] = run, ["effectId"] = effect["id"]!.DeepClone(), ["stepIndex"] = request["stepIndex"]!.DeepClone(),
            ["leaseGeneration"] = spec["lease"]!["generation"]!.DeepClone(), ["scopeDigest"] = scope["digest"]!.DeepClone(),
            ["epoch"] = scope["epoch"]!.DeepClone(), ["sourceRevision"] = scope["sourceRevision"]!.DeepClone(),
            ["serverSequence"] = scope["serverSequence"]!.DeepClone(), ["payloadSha256"] = payload, ["policyDigest"] = policy.Digest,
            ["deadlineMs"] = spec["deadlineMs"]!.DeepClone() };
    }

    private static void RequireVerified(JsonObject decision, string run, string scope, string? effect)
    {
        if ((bool?)decision["verified"] != true || (string?)decision["runId"] != run || (string?)decision["scopeDigest"] != scope
            || (string?)decision["effectId"] != effect) throw new InvalidOperationException("QUESTION_VERIFIER_UNAVAILABLE");
    }

    private (JsonObject Outcome, JsonObject Receipt) ValidateResult(JsonObject returned, JsonObject effect, JsonObject request, string payload)
    {
        if ((string?)returned["status"] != "executed" || returned["receiptError"] is not null
            || returned["receipt"] is not JsonObject receipt || returned["envelope"] is not JsonObject outcome
            || (string?)outcome["effectId"] != (string?)effect["id"] || (string?)receipt["kind"] != (string?)effect["kind"]
            || (string?)receipt["payloadSha256"] != payload || (string?)receipt["requestedMode"] != "only_in_cloud"
            || (string?)receipt["selectedMode"] != "only_in_cloud" || (string?)receipt["routeOrigin"] != "core_cloud_only"
            || !new[] { "runId", "effectId", "scopeDigest", "reservationId", "leaseGeneration", "stepIndex", "epoch",
                "sourceVersions", "sdkVersion", "surface", "transportId", "task", "mode" }
                .All(field => JsonNode.DeepEquals(request[field], receipt[field]))
            || (string?)receipt["modelProfileId"] != (string?)request["modelProfile"]?["id"]
            || (string?)receipt["modelConfigDigest"] != (string?)request["modelProfile"]?["configDigest"])
            throw new InvalidOperationException("QUESTION_RECEIPT_BINDING");
        var idempotency = new JsonObject { ["ownerId"] = owner, ["kind"] = effect["kind"]!.DeepClone(), ["payloadSha256"] = payload };
        foreach (var field in new[] { "runId", "effectId", "stepIndex", "leaseGeneration", "reservationId" })
            idempotency[field] = request[field]!.DeepClone();
        if ((string?)receipt["requestIdempotencyKey"] != QuestionWire.Hash(idempotency)) throw new InvalidOperationException("QUESTION_RECEIPT_OWNER");
        bool correct = ((string?)effect["kind"], (string?)outcome["type"]) switch {
            ("measure_input", "input_measured") => JsonNode.DeepEquals(outcome["measurements"], receipt["measurements"]),
            ("measure_input", "input_measurement_failed") or ("invoke_sdk", "sdk_failed") =>
                JsonNode.DeepEquals(outcome["error"], receipt["error"]),
            ("invoke_sdk", "sdk_returned") => JsonNode.DeepEquals(outcome["request"], request)
                && (string?)receipt["observation"]?["rawSha256"] == QuestionWire.HashText(QuestionWire.Text(outcome, "rawOutput"))
                && new[] { "observedLocal", "observedCloud", "verifiedUnused", "finishReason", "provenance" }
                    .All(field => JsonNode.DeepEquals(outcome[field], receipt[field])),
            _ => false,
        };
        if (!correct) throw new InvalidOperationException("QUESTION_RECEIPT_MISMATCH");
        return (outcome, receipt);
    }
}

internal static class QuestionWire
{
    internal static string Text(JsonNode node, string field) => (string?)node[field] ?? throw new InvalidDataException();
    internal static string HashText(string text) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));
    internal static string Hash(JsonNode value) => HashText(Canonical(value));
    internal static bool IsId(string value) => value.Length is > 0 and <= 149 &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or ':' or '-');

    private static string JsString(string text)
    {
        var result = new StringBuilder("\"");
        foreach (char c in text)
        {
            result.Append(c switch {
                '"' => "\\\"", '\\' => "\\\\", '\b' => "\\b", '\t' => "\\t", '\n' => "\\n", '\f' => "\\f", '\r' => "\\r",
                < ' ' => $"\\u{(int)c:x4}", _ => c.ToString(),
            });
        }
        return result.Append('"').ToString();
    }

    private static string Canonical(JsonNode? value) => value switch {
        null => "null",
        JsonObject obj => "{" + string.Join(",", obj.OrderBy(pair => pair.Key, StringComparer.Ordinal)
            .Select(pair => JsString(pair.Key) + ":" + Canonical(pair.Value))) + "}",
        JsonArray array => "[" + string.Join(",", array.Select(Canonical)) + "]",
        JsonValue scalar when scalar.TryGetValue<string>(out var text) => JsString(text),
        _ => value.ToJsonString(),
    };

    internal static JsonObject Event(JsonObject effect, string type, params (string Key, JsonNode? Value)[] fields)
    {
        var result = new JsonObject { ["type"] = type, ["effectId"] = effect["id"]!.DeepClone() };
        foreach (var field in fields) result[field.Key] = field.Value;
        return result;
    }
}
