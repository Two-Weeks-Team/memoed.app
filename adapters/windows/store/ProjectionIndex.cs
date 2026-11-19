using System.Runtime.Versioning;
using System.Text;
using System.Text.Json.Nodes;
using static Memoed.Store.ProtectedStore;

namespace Memoed.Store;

[SupportedOSPlatform("windows")]
public sealed class ProjectionIndex(ProtectedStore store)
{
    public IReadOnlyList<string> Current() => store.Projections();

    /// <summary>Runs the Store snapshot through a trusted, synchronous Core entry point.</summary>
    public string Search(string spec, Func<string, string> processCore) => Search(spec, false, processCore);

    public string Search(string spec, bool includeOriginalAccess, Func<string, string> processCore)
    {
        Require(Encoding.UTF8.GetByteCount(spec) <= 65_536, "INVALID_SEARCH_SCOPE");
        var plan = Object(spec);
        Require((string?)plan["ownerId"] == store.OwnerId && plan["sourceIds"] is JsonArray { Count: <= 128 },
            "INVALID_SEARCH_SCOPE");
        var scope = plan["sourceIds"]!.AsArray().Select(id =>
        {
            Require(id is JsonValue value && value.TryGetValue<string>(out var text) && text.Length <= 128,
                "INVALID_SEARCH_SCOPE");
            return Opaque((string)id!);
        }).ToArray();
        Require(scope.Distinct(StringComparer.Ordinal).Count() == scope.Length, "INVALID_SEARCH_SCOPE");
        Require(plan["query"] is JsonValue queryValue && queryValue.TryGetValue<string>(out var queryText) &&
            Encoding.UTF8.GetByteCount(queryText) <= 1024, "INVALID_SEARCH_QUERY");
        Require(plan["limit"] is JsonValue limitValue && limitValue.TryGetValue<int>(out var limitNumber) &&
            limitNumber is >= 1 and <= 8, "INVALID_SEARCH_LIMIT");
        var query = (string)plan["query"]!;
        var limit = (int)plan["limit"]!;
        plan["candidateMode"] = "index";

        return store.WithSearchSnapshot(scope, (sources, indexed, generation) =>
        {
            var groups = Terms(query, processCore);
            var hits = SelectHits(groups, indexed, processCore);
            var response = SearchBatches(plan, sources, hits, limit, processCore);
            if (!includeOriginalAccess) return response;
            var envelope = Object(response);
            if ((bool?)envelope["ok"] != true) return response;
            envelope["originalAccess"] = new JsonObject { ["ownerId"] = store.OwnerId, ["generation"] = generation };
            return envelope.ToJsonString(JsonOptions);
        });
    }

    private static string SearchBatches(JsonObject plan, List<JsonObject> sources,
        List<JsonObject> hits, int limit, Func<string, string> core)
    {
        string SearchRows(JsonObject spec, IEnumerable<JsonObject> rows, IEnumerable<JsonObject> selected) =>
            Request(new JsonObject
            {
                ["schemaVersion"] = 1, ["operation"] = "source_search",
                ["spec"] = spec.DeepClone(),
                ["sources"] = new JsonArray(rows.Select(x => x.DeepClone()).ToArray()),
                ["indexHits"] = new JsonArray(selected.Select(x => x.DeepClone()).ToArray())
            }, core);

        const int batchSize = 8;
        if (sources.Count <= batchSize) return SearchRows(plan, sources, hits);
        plan["limit"] = batchSize;
        var hitsBySource = hits.ToDictionary(hit => (string)hit["sourceId"]!, StringComparer.Ordinal);
        var batches = new JsonArray();
        foreach (var rows in sources.Chunk(batchSize))
        {
            var selected = rows.Select(row => (string)row["id"]!)
                .Where(hitsBySource.ContainsKey).Select(id => hitsBySource[id]);
            var output = SearchRows(plan, rows, selected);
            var envelope = Object(output);
            if ((bool?)envelope["ok"] != true) return output;
            batches.Add(envelope["result"]!.DeepClone());
        }
        // Each batch returns every local lineage representative to Core.
        return Request(new JsonObject
        {
            ["schemaVersion"] = 1, ["operation"] = "source_search_merge", ["limit"] = limit, ["batches"] = batches
        }, core);
    }

    private static string Request(JsonObject request, Func<string, string> core)
    {
        var input = request.ToJsonString(JsonOptions);
        Require(Encoding.UTF8.GetByteCount(input) <= 4 * 1024 * 1024, "SEARCH_INPUT_TOO_LARGE");
        return core(input);
    }

    private static string[][] Terms(string text, Func<string, string> core)
    {
        var response = Object(Request(new JsonObject
        {
            ["schemaVersion"] = 1, ["operation"] = "source_search_terms", ["text"] = text
        }, core));
        Require((bool?)response["ok"] == true && response["result"] is JsonArray, "SEARCH_TERMS_FAILED");
        return response["result"]!.AsArray().Select(group =>
        {
            Require(group is JsonArray { Count: >= 1 and <= 2 }, "INVALID_SEARCH_TERMS");
            return group!.AsArray().Select(item =>
            {
                var key = (string?)item;
                Require(key is { Length: 65 } && key[0] == 'm' &&
                    key.Skip(1).All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'), "INVALID_SEARCH_TERMS");
                return key!;
            }).ToArray();
        }).ToArray();
    }

    private static List<JsonObject> SelectHits(string[][] groups, List<JsonObject> sources, Func<string, string> core)
    {
        if (groups.Length == 0 || sources.Count == 0) return [];
        using var fts = new SQLite(":memory:");
        fts.Exec("PRAGMA temp_store=MEMORY");
        fts.Exec("CREATE VIRTUAL TABLE candidates USING fts4(tokens, tokenize=simple)");
        for (int i = 0; i < sources.Count; i++)
        {
            var content = sources[i]["correction"] ?? sources[i]["content"];
            if (content is null) continue;
            var keys = Terms((string)content["body"]!, core).SelectMany(group => group).Distinct(StringComparer.Ordinal);
            fts.Exec("INSERT INTO candidates(docid,tokens) VALUES(?,?)", i + 1, string.Join(" ", keys));
        }

        HashSet<long>? matches = null;
        foreach (var group in groups)
        {
            // Bind one fixed-width Core key at a time. FTS4 only parses one token.
            var alternatives = new HashSet<long>();
            foreach (var key in group)
                foreach (var row in fts.Rows("SELECT docid FROM candidates WHERE tokens MATCH ?", key))
                    alternatives.Add((long)row[0]!);
            if (matches is null) matches = alternatives;
            else matches.IntersectWith(alternatives);
            if (matches.Count == 0) return [];
        }
        return matches!.Select(id =>
        {
            var source = sources[checked((int)id) - 1];
            return new JsonObject { ["sourceId"] = (string)source["id"]!, ["version"] = Version(source) };
        }).ToList();
    }
}
