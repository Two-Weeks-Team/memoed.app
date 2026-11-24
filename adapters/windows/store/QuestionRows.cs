using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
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
            return CurrentQuestionRow(runId, generation)?.ToJsonString(JsonOptions);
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
            if (QuestionRetired(runId) || QuestionDependencies(data) is not { } related || !QuestionSourcesCurrent(related, generation))
                return false;
            var previous = ReadQuestionObject("question_workflow", runId, runId, generation);
            if (previous?.ToJsonString(JsonOptions) != expected) return false;
            if (previous is not null && (!Same(QuestionDependencies(previous), related) || !Same(previous["evidence"], data["evidence"])))
                return false;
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
        var latest = (string?)ReadQuestionObject("question_latest", "latest", "question-workspace", generation)?["id"];
        return latest is not null && CurrentQuestionRow(Opaque(latest), generation) is not null ? latest : null;
    });

    private JsonObject? CurrentQuestionRow(string runId, long generation)
    {
        if (QuestionRetired(runId)) return null;
        var row = ReadQuestionObject("question_workflow", runId, runId, generation);
        var versions = QuestionDependencies(row);
        return versions is not null && QuestionSourcesCurrent(versions, generation) ? row : null;
    }

    // 21c5b66 rows had no format marker. Their pinned spec and evidence are
    // still authoritative dependency declarations, including pending outputs.
    private static JsonArray? QuestionDependencies(JsonObject? row)
    {
        if (row?["snapshot"] is not JsonObject snapshot || snapshot["state"] is not JsonObject state
            || state["spec"] is not JsonObject spec || spec["scope"] is not JsonObject scope
            || scope["sourceVersions"] is not JsonArray versions || scope["sources"] is not JsonArray refs
            || row["evidence"] is not JsonArray pointers || row["claims"] is not JsonObject || row["outcomes"] is not JsonObject
            || refs.Count != versions.Count || pointers.Count != versions.Count) return null;
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in versions)
        {
            if (item is not JsonObject version || version["sourceId"] is not JsonValue sourceValue
                || !sourceValue.TryGetValue<string>(out var id) || string.IsNullOrEmpty(id) || !ids.Add(id)
                || version["rowRevision"] is not JsonValue rev || !rev.TryGetValue<long>(out var revision) || revision <= 0
                || !refs.Any(reference => reference is JsonObject sourceRef && Same(sourceRef["originalId"], version["sourceId"])
                    && Same(sourceRef["revision"], rev))
                || !pointers.Any(pointer => pointer is JsonObject evidence && Same(evidence["version"], version)))
                return null;
        }
        if (spec["records"] is not JsonArray records || records.Any(record => record is not JsonObject value
            || value["original"] is not JsonObject original || original["id"] is not JsonValue idValue
            || !idValue.TryGetValue<string>(out var id) || !ids.Contains(id))) return null;
        return versions;
    }

    private bool QuestionSourcesCurrent(JsonArray versions, long generation)
    {
        foreach (var version in versions)
        {
            string id = Opaque((string)version!["sourceId"]!);
            if (TombstoneLocked(id) is not null) return false;
            var metadata = SourceMetadataLocked(id);
            if (metadata is null || metadata.Value.Envelope.Generation != generation) return false;
            var source = metadata.Value.Source;
            if ((string?)source["status"] != "active" || (string?)source["origin"] == "shared"
                || !Same(source["rowRevision"], version["rowRevision"]) || !Same(source["contentRevision"], version["contentRevision"])
                || !Same(source["sourceEpoch"], version["accessEpoch"])) return false;
        }
        return true;
    }

    private static string QuestionRetirementKey(string runId) => "retiredQuestion:" + Hash(Encoding.UTF8.GetBytes(runId));
    private bool QuestionRetired(string runId) => Meta(QuestionRetirementKey(runId)) == GenerationLocked.ToString();

    private void PurgeQuestionRowsLocked(string sourceId)
    {
        var rows = RecordKeys("kind='question_workflow'");
        if (rows.Count == 0) return;
        var pointer = ReadQuestionForPurge("question_latest", "latest", "question-workspace");
        string? latest = pointer?["id"] is JsonValue id && id.TryGetValue<string>(out var current) ? current : null;
        if (latest is null) db.Exec("DELETE FROM records WHERE kind='question_latest' AND id='latest'");
        foreach (var (_, runId) in rows)
        {
            var versions = QuestionDependencies(ReadQuestionForPurge("question_workflow", runId, runId));
            if (versions is not null && !versions.Any(version => (string?)version?["sourceId"] == sourceId)) continue;
            // The durable barrier contains a hash of the opaque run ID and its
            // Store generation only. It shares the source tombstone write.
            SetMeta(QuestionRetirementKey(runId), GenerationLocked.ToString());
            db.Exec("DELETE FROM records WHERE kind='question_workflow' AND id=?", runId);
            if (latest == runId) db.Exec("DELETE FROM records WHERE kind='question_latest' AND id='latest'");
        }
    }

    private JsonObject? ReadQuestionForPurge(string kind, string id, string source)
    {
        try { return ReadQuestionObject(kind, id, source, GenerationLocked); }
        catch (JsonException) { return null; }
        catch (CryptographicException) { return null; }
        catch (InvalidOperationException error) when (error.Message is "QUESTION_ROW_BINDING" or "RECORD_BINDING_FAILED" or "NONCE_LEDGER_MISSING")
        { return null; }
    }

    private JsonObject? ReadQuestionObject(string kind, string id, string source, long generation)
    {
        var row = Stored(kind, id);
        if (row is null) return null;
        Require(row.Source == source && row.Generation == generation, "QUESTION_ROW_BINDING");
        var plaintext = Unseal(row);
        try { return JsonNode.Parse(plaintext) as JsonObject ?? throw new JsonException("INVALID_QUESTION_ROW"); }
        finally { CryptographicOperations.ZeroMemory(plaintext); }
    }
}
