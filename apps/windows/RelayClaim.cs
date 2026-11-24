using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal static class RelayClaim
{
    // The imported invocation contains an effect with private text. Only the
    // exact control fields below can be sent in clear to the authority.
    internal static void ValidateTextClaim(JsonObject claim, string? effectKind)
    {
        Opaque(claim, "idempotencyKey");
        Digest(claim, "effectSha256");
        if (claim.ContainsKey("workspaceId")) Opaque(claim, "workspaceId");
        if (claim.ContainsKey("scopeId")) Opaque(claim, "scopeId");
        if ((string?)claim["operation"] == "claim_measurement" && effectKind == "measure_input")
        {
            Known(claim, "operation", "workspaceId", "scopeId", "idempotencyKey", "effectSha256", "policyId", "binding", "sourceVersions");
            Opaque(claim, "policyId");
            if (claim["binding"] is not JsonObject binding || claim["sourceVersions"] is not JsonArray { Count: <= 128 } versions)
                throw new InvalidDataException();
            Known(binding, "workspaceId", "scopeId", "requestKey", "requesterId", "runId", "effectId", "stepIndex", "leaseGeneration",
                "epoch", "sourceRevision", "serverSequence", "deadlineMs", "scopeDigest", "policyDigest", "payloadSha256", "queryDigest");
            foreach (string field in new[] { "workspaceId", "scopeId", "requestKey", "requesterId", "runId", "effectId" }) Opaque(binding, field);
            foreach (string field in new[] { "stepIndex", "leaseGeneration", "epoch", "sourceRevision", "serverSequence", "deadlineMs" }) Counter(binding, field);
            foreach (string field in new[] { "scopeDigest", "policyDigest", "payloadSha256" }) Digest(binding, field);
            if (binding.ContainsKey("queryDigest")) Digest(binding, "queryDigest");
            foreach (var entry in versions)
            {
                if (entry is not JsonObject version) throw new InvalidDataException();
                Known(version, "sourceId", "contentRevision", "rowRevision", "contentDigest", "tombstoneGeneration", "accessEpoch", "judgmentRevision");
                Opaque(version, "sourceId");
                Digest(version, "contentDigest");
                foreach (string field in new[] { "contentRevision", "rowRevision", "tombstoneGeneration" }) Counter(version, field);
                foreach (string field in new[] { "accessEpoch", "judgmentRevision" }) if (version.ContainsKey(field)) Counter(version, field);
            }
        }
        else if ((string?)claim["operation"] == "claim_dispatch" && effectKind == "invoke_sdk")
        {
            Known(claim, "operation", "workspaceId", "scopeId", "idempotencyKey", "effectSha256", "runId", "reservationId", "receiptId",
                "effectId", "payloadSha256", "policyDigest", "mediaSha256");
            foreach (string field in new[] { "scopeId", "runId", "reservationId", "receiptId", "effectId" }) Opaque(claim, field);
            Digest(claim, "payloadSha256");
            Digest(claim, "policyDigest");
            if (claim["mediaSha256"] is not null) throw new InvalidDataException();
        }
        else throw new InvalidDataException();
    }

    private static void Known(JsonObject value, params string[] keys)
    {
        if (value.Any(field => !keys.Contains(field.Key, StringComparer.Ordinal))) throw new InvalidDataException();
    }

    private static void Opaque(JsonObject owner, string field)
    {
        int limit = field is "effectId" or "reservationId" ? 149 : 128;
        if (owner[field] is not JsonValue value || !value.TryGetValue<string>(out var id) || id.Length < 1 || id.Length > limit
            || id.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '.' and not '_' and not ':' and not '-')) throw new InvalidDataException();
    }

    private static void Digest(JsonObject owner, string field)
    {
        if (owner[field] is not JsonValue value || !value.TryGetValue<string>(out var digest) || digest.Length != 64
            || digest.Any(c => !char.IsAsciiDigit(c) && c is not (>= 'a' and <= 'f'))) throw new InvalidDataException();
    }

    private static void Counter(JsonObject owner, string field)
    {
        if (owner[field] is not JsonValue value || !value.TryGetValue<long>(out var number) || number < 0 || number > 9_007_199_254_740_991)
            throw new InvalidDataException();
    }
}
