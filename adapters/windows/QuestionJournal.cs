using System.Text.Json.Nodes;

public interface IQuestionJournalRow
{
    string? Read();
    bool CompareExchange(string? expected, string next);
}

/// <summary>The Core snapshot, outbox claims and outcomes move together behind a protected row CAS.</summary>
public sealed class QuestionJournal(string runId, IQuestionJournalRow row, string? initialEvidence = null) : IMemoedJournal
{
    private static JsonObject Parse(string value) => JsonNode.Parse(value)!.AsObject();
    private static JsonObject Map(JsonObject data, string key) => data[key]!.AsObject();
    private static JsonObject State(JsonObject data) => data["snapshot"]!["state"]!.AsObject();

    private bool Update(Func<JsonObject, bool> update)
    {
        for (int attempt = 0; attempt < 8; attempt++)
        {
            string? prior = row.Read();
            var data = prior is null ? new JsonObject {
                ["claims"] = new JsonObject(), ["outcomes"] = new JsonObject(), ["evidence"] = JsonNode.Parse(initialEvidence ?? "[]")
            } : Parse(prior);
            if (!update(data)) return false;
            if (row.CompareExchange(prior, data.ToJsonString())) return true;
        }
        throw new InvalidOperationException("QUESTION_JOURNAL_CONTENTION");
    }

    public Task<bool> CommitAsync(long expectedRevision, string result)
    {
        var snapshot = Parse(result);
        var state = snapshot["state"]!.AsObject();
        if ((long?)state["revision"] != expectedRevision + 1 || (string?)state["spec"]?["runId"] != runId
            || (string?)state["spec"]?["kind"] != "text_goal") throw new InvalidOperationException("QUESTION_JOURNAL_BINDING");
        return Task.FromResult(Update(data => {
            if (((long?)data["snapshot"]?["state"]?["revision"] ?? 0) != expectedRevision) return false;
            if (expectedRevision != 0 && !JsonNode.DeepEquals(State(data)["spec"]?["ownerId"], state["spec"]?["ownerId"]))
                throw new InvalidOperationException("QUESTION_JOURNAL_OWNER");
            data["snapshot"] = snapshot.DeepClone();
            return true;
        }));
    }

    public Task<bool> ClaimAsync(string effectId, long expectedRevision) => Task.FromResult(Update(data => {
        if (data["snapshot"] is null || !effectId.StartsWith(runId + ":", StringComparison.Ordinal)
            || (long?)State(data)["revision"] != expectedRevision || State(data)["pending"] is not JsonObject pending
            || (string?)pending["id"] != effectId || Map(data, "claims").ContainsKey(effectId)) return false;
        Map(data, "claims")[effectId] = pending.DeepClone();
        return true;
    }));

    public Task RecordOutcomeAsync(string effect, string result)
    {
        var command = Parse(effect);
        var outcome = Parse(result);
        string id = (string)command["id"]!;
        if ((string?)outcome["effectId"] != id) throw new InvalidOperationException("QUESTION_OUTCOME_BINDING");
        Update(data => {
            if (!JsonNode.DeepEquals(command, Map(data, "claims")[id])) throw new InvalidOperationException("QUESTION_EFFECT_NOT_CLAIMED");
            if (Map(data, "outcomes")[id] is { } previous)
            {
                if (!JsonNode.DeepEquals(previous, outcome)) throw new InvalidOperationException("QUESTION_OUTCOME_CONFLICT");
                return false;
            }
            Map(data, "outcomes")[id] = outcome.DeepClone();
            return true;
        });
        return Task.CompletedTask;
    }

    public Task<string?> LoadAsync(string id)
    {
        if (id != runId) throw new InvalidOperationException("QUESTION_RUN_BINDING");
        return Task.FromResult(row.Read() is { } data ? Parse(data)["snapshot"]!.ToJsonString() : null);
    }

    public Task<string?> LoadOutcomeAsync(string effectId, string kind)
    {
        var data = row.Read() is { } value ? Parse(value) : null;
        return Task.FromResult((string?)data?["claims"]?[effectId]?["kind"] == kind
            ? data?["outcomes"]?[effectId]?.ToJsonString() : null);
    }

    public string Evidence() => row.Read() is { } data ? Parse(data)["evidence"]!.ToJsonString() : initialEvidence ?? "[]";
}
