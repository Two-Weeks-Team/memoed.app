using System.Runtime.Versioning;
using System.Text.Json.Nodes;

namespace Memoed.Store;

[SupportedOSPlatform("windows")]
public sealed partial class ProtectedStore
{
    // Return current local entries, including unindexed recordings, from one
    // protected snapshot. The caller's search denominator is this bounded set.
    public (long Generation, IReadOnlyList<string> Sources, bool Truncated) LocalLibrary()
    {
        return ReadTransaction(() =>
        {
            RequireSearchReady();
            var sources = new List<JsonObject>();
            foreach (var row in db.Rows("SELECT id FROM records WHERE kind='source'"))
            {
                if (SearchableSource((string)row[0]!) is not { } source || (bool?)source["isSample"] != false
                    || (string?)source["origin"] == "shared") continue;
                sources.Add(source);
            }
            var selected = sources.OrderByDescending(source => (long)source["recordedAtMs"]!)
                .ThenBy(source => (string)source["id"]!, StringComparer.Ordinal).Take(128)
                .Select(source => source.ToJsonString(JsonOptions)).ToArray();
            return (GenerationLocked, (IReadOnlyList<string>)selected, sources.Count > selected.Length);
        });
    }

    public byte[] LocalOriginal(string sourceId, long generation, string expectedSource)
    {
        var expected = Object(expectedSource);
        return ReadTransaction(() =>
        {
            CheckGeneration(generation);
            var source = SearchableSource(sourceId);
            Require(source is not null && !Removed(source) && (string?)source["origin"] != "shared"
                && Same(Version(source), Version(expected)), "STALE_ORIGINAL");
            var original = source!["original"]!.AsObject();
            Require((string?)original["availability"] == "local", "ORIGINAL_UNAVAILABLE");
            var handle = (string)original["handle"]!;
            var descriptor = Stored("media", handle);
            Require(descriptor?.Source == sourceId, "FOREIGN_ORIGINAL");
            return ReadBoundedOriginal(descriptor!, original, 16 * 1024 * 1024);
        });
    }
}
