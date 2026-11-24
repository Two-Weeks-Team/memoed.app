using System.Runtime.Versioning;
using System.Text;
using System.Text.Json.Nodes;

namespace Memoed.Store;

[SupportedOSPlatform("windows")]
public sealed partial class ProtectedStore
{
    public (string Version, string Record, string Quote)? ReadQuestionEvidence(string access, string card,
        Func<string, string> processCore, Func<string, byte[], string> processOriginal)
    {
        if ((string?)Object(card)["matchOrigin"] != "original_text") return null;
        return WithVerifiedTextOriginal<(string, string, string)?>(access, card, processCore, processOriginal, _ => null, (current, raw) => {
            var result = Object(raw)["result"];
            var source = current.Source;
            if ((string?)result?["status"] != "local" || (string?)result?["target"]?["quote"] is not { } quote
                || (string?)source["status"] != "active" || (bool?)source["isSample"] != false
                || (string?)source["origin"] == "shared" || source["correction"] is not null
                || (string?)source["kind"] is not ("note" or "web")) return null;
            var content = source["content"]!;
            if ((string?)content["body"] is not { } body || Encoding.UTF8.GetByteCount(body) > 2_048) return null;
            var manifest = Object(processCore(new JsonObject { ["schemaVersion"] = 1, ["operation"] = "content_manifest",
                ["sourceKind"] = source["kind"]!.DeepClone(), ["content"] = content.DeepClone() }.ToJsonString()));
            if ((bool?)manifest["ok"] != true) return null;
            var record = new JsonObject {
                ["original"] = new JsonObject { ["id"] = source["id"]!.DeepClone(), ["kind"] = source["kind"]!.DeepClone(),
                    ["capturedAt"] = DateTimeOffset.FromUnixTimeMilliseconds((long)source["firstObservedAtMs"]!).UtcDateTime.ToString("O") },
                ["revision"] = source["rowRevision"]!.DeepClone(), ["deleted"] = false, ["content"] = content.DeepClone(),
            };
            var version = new JsonObject { ["sourceId"] = source["id"]!.DeepClone(), ["rowRevision"] = source["rowRevision"]!.DeepClone(),
                ["contentRevision"] = source["contentRevision"]!.DeepClone(), ["contentDigest"] = manifest["result"]!["contentDigest"]!.DeepClone(),
                ["tombstoneGeneration"] = 0, ["accessEpoch"] = source["sourceEpoch"]!.DeepClone() };
            return (version.ToJsonString(), record.ToJsonString(), quote);
        });
    }

    public string? ReadQuestionRow(string runId, long generation)
    {
        Opaque(runId);
        return ReadTransaction(() => {
            CheckGeneration(generation);
            return ReadQuestionObject("question_workflow", runId, runId, generation)?.ToJsonString(JsonOptions);
        });
    }

    public bool SaveQuestionRow(string runId, long generation, string? expected, string next)
    {
        Opaque(runId);
        var data = Object(next);
        var state = data["snapshot"]?["state"];
        Require((string?)state?["spec"]?["runId"] == runId && (string?)state?["spec"]?["kind"] == "text_goal",
            "QUESTION_ROW_BINDING");
        return Write(() => {
            CheckGeneration(generation);
            var previous = ReadQuestionObject("question_workflow", runId, runId, generation);
            if (previous?.ToJsonString(JsonOptions) != expected) return false;
            var stored = Stored("question_workflow", runId);
            long revision = (stored?.Revision ?? 0) + 1;
            PutObject("question_workflow", runId, runId, revision, data);
            if (previous is null)
                PutObject("question_latest", "latest", "question-workspace", (Stored("question_latest", "latest")?.Revision ?? 0) + 1,
                    new JsonObject { ["id"] = runId });
            return true;
        }, reservationCount: 2);
    }

    public string? LatestQuestion(long generation) => ReadTransaction(() => {
        CheckGeneration(generation);
        return (string?)ReadQuestionObject("question_latest", "latest", "question-workspace", generation)?["id"];
    });

    private JsonObject? ReadQuestionObject(string kind, string id, string source, long generation)
    {
        var row = Stored(kind, id);
        if (row is null) return null;
        Require(row.Source == source && row.Generation == generation, "QUESTION_ROW_BINDING");
        var plaintext = Unseal(row);
        try { return JsonNode.Parse(plaintext)!.AsObject(); }
        finally { System.Security.Cryptography.CryptographicOperations.ZeroMemory(plaintext); }
    }
}
