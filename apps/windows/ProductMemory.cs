using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Memoed.Store;

namespace Memoed.Windows;

internal sealed record MemoryEntry(string Id, string Kind, string Label, long Generation, string Source,
    string? Card = null, string? OriginalAccess = null)
{
    public string Display => Kind switch {
        "note" => "Record · " + Label, "web" => "Reference · " + Label, _ => Label,
    };
}

internal sealed class ProductMemory : IDisposable
{
    private const string ClockDomain = "windows-product-monotonic";
    private const string Owner = "windows-local-library";
    private readonly ProtectedStore store;

    internal ProductMemory(string root)
    {
        store = new ProtectedStore(root, Owner);
        try
        {
            store.Recover(new JsonObject { ["schemaVersion"] = 1, ["policyVersion"] = 1, ["ownerId"] = Owner,
                ["confirmed"] = true, ["sequence"] = 0, ["tombstones"] = new JsonArray() }.ToJsonString());
        }
        catch { store.Dispose(); throw; }
    }

    internal async Task SaveNoteAsync(string text, bool reference)
    {
        byte[] bytes = MemorySource.TextBytes(text);
        try { await SaveAsync(reference ? "web" : "note", bytes, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), reference, text); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    internal Task SaveCaptureAsync(CapturedOriginal capture) => SaveAsync(capture.Kind, capture.Bytes, capture.RecordedAtMs, false);

    private async Task SaveAsync(string kind, byte[] bytes, long recordedAtMs, bool reference, string? text = null)
    {
        string id = Guid.NewGuid().ToString("N");
        var source = MemorySource.Describe(Owner, id, kind, bytes, recordedAtMs, reference, text);
        await MutateAsync(source, new JsonObject { ["type"] = "ingest" }, store.Generation, bytes);
    }

    internal (IReadOnlyList<MemoryEntry> Entries, bool Truncated) Find(string query)
    {
        var (generation, sources, truncated) = store.LocalLibrary();
        var entries = sources.Select(Parse).ToDictionary(source => (string)source["id"]!);
        if (string.IsNullOrWhiteSpace(query))
            return (entries.Values.Select(source => Entry(source, generation)).ToArray(), truncated);

        var lookup = Parse(store.SearchSources(new JsonObject {
            ["ownerId"] = Owner, ["query"] = query, ["limit"] = 8,
            ["sourceIds"] = new JsonArray(entries.Keys.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()),
        }.ToJsonString()));
        var result = Result(lookup);
        var access = Parse(lookup["originalAccess"]!.ToJsonString());
        if ((long)access["generation"]! != generation) throw new InvalidOperationException();
        return (result["cards"]!.AsArray().Select(card => {
            var source = entries[(string)card!["sourceId"]!];
            if ((long?)source["rowRevision"] != (long?)card["version"]?["rowRevision"]) throw new InvalidOperationException();
            return Entry(source, generation) with { Label = (string)card["excerpt"]!, Card = card.ToJsonString(), OriginalAccess = access.ToJsonString() };
        }).ToArray(), truncated || (bool?)result["truncated"] == true);
    }

    private static MemoryEntry Entry(JsonObject source, long generation)
    {
        string kind = (string)source["kind"]!;
        string label = (string?)((source["correction"] ?? source["content"])?["body"]) ??
            $"{(kind == "audio" ? "Microphone recording" : "Screen capture")} · {DateTimeOffset.FromUnixTimeMilliseconds((long)source["recordedAtMs"]!).ToLocalTime():g}";
        if (label.Length > 120) label = label[..120] + "…";
        return new((string)source["id"]!, kind, label, generation, source.ToJsonString());
    }

    internal byte[] Original(MemoryEntry entry) => store.LocalOriginal(entry.Id, entry.Generation, entry.Source);

    internal long Generation => store.Generation;
    internal string? LatestQuestion(long generation) => store.LatestQuestion(generation);
    internal IQuestionJournalRow QuestionRow(string run, long generation) => new Row(store, run, generation);

    internal QuestionEvidence? ResolveQuestion(string access, string card)
    {
        if (store.ReadQuestionEvidence(access, card, MemoedCore.ProcessText, MemoedCore.ProcessOriginal) is not { } verified) return null;
        return new QuestionEvidence(access, card, Parse(verified.Version), Parse(verified.Record), verified.Quote);
    }

    private sealed class Row(ProtectedStore store, string run, long generation) : IQuestionJournalRow
    {
        public string? Read() => store.ReadQuestionRow(run, generation);
        public bool CompareExchange(string? expected, string next) => store.SaveQuestionRow(run, generation, expected, next);
    }

    internal string OriginalText(MemoryEntry entry)
    {
        if (entry.Card is { } card && entry.OriginalAccess is { } access)
        {
            var verified = Result(Parse(store.OpenTextOriginal(access, card)));
            if ((string?)verified["status"] != "local" || verified["target"]?["quote"] is not JsonValue quote)
                throw new InvalidOperationException();
            return quote.GetValue<string>();
        }
        var bytes = Original(entry);
        try { return new UTF8Encoding(false, true).GetString(bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    internal async Task CorrectAsync(MemoryEntry entry, string text)
    {
        byte[] bytes = MemorySource.TextBytes(text);
        CryptographicOperations.ZeroMemory(bytes);
        if (entry.Kind is not ("note" or "web")) throw new InvalidOperationException();
        var source = Parse(entry.Source);
        await MutateAsync(source, new JsonObject { ["type"] = "correct_text", ["body"] = text,
            ["recordedAtMs"] = Math.Max((long)source["recordedAtMs"]!, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) }, entry.Generation);
    }

    internal string Prepare(MemoryEntry entry)
    {
        string original = OriginalText(entry);
        var source = Parse(entry.Source);
        return (string?)source["correction"]?["body"] ?? original;
    }

    private async Task MutateAsync(JsonObject source, JsonObject mutation, long generation, byte[]? original = null)
    {
        string id = (string)source["id"]!, run = Guid.NewGuid().ToString("N");
        string? handle = (string?)source["original"]?["handle"];
        long Now() => (long)Stopwatch.GetElapsedTime(0).TotalMilliseconds;
        long started = Now();
        var ports = new MemoedSourceStorePorts(store, id, generation, (long)source["sourceEpoch"]!, Now,
            name => Task.FromResult(name == handle ? original : null));
        var runtime = new MemoedRuntime(MemoedCore.ProcessText, ports, new MemoedStoreJournal(store.Journal(run, id, generation)),
            Now, engine: MemoedEngine.Source, clockDomain: ClockDomain);
        mutation["source"] = source;
        await runtime.StartAsync(new JsonObject { ["runId"] = run, ["clockDomain"] = ClockDomain,
            ["startedAtMs"] = started, ["stopAtMs"] = started + 120_000, ["mutation"] = mutation }.ToJsonString());
        var view = await runtime.RunAsync();
        if (view is null || (bool?)Parse(view)["saved"] != true) throw new InvalidOperationException();
    }

    private static JsonObject Parse(string json) => JsonNode.Parse(json)!.AsObject();
    private static JsonObject Result(JsonObject value) => (bool?)value["ok"] == true ? value["result"]!.AsObject() : throw new InvalidOperationException();
    public void Dispose() => store.Dispose();
}
