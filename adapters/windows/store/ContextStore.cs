using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace Memoed.Store;

public sealed partial class ProtectedStore
{
    private const int MaxContextImageBytes = 100 * 1024 * 1024;

    public SourceJournal CollectionJournal(string contextId, long generation) => new(this, Opaque(contextId), generation);

    public string? ContextOriginal(string contextId) => ReadTransaction(() =>
    {
        Opaque(contextId);
        RequireSearchReady();
        CryptographicOperations.ZeroMemory(keys.Key(ActiveKey, false));
        if (ContextRemoved(contextId)) return null;
        var original = ContextOriginalLocked(contextId, GenerationLocked);
        return original is null ? null : Canonical(original);
    });

    /// <summary>Publishes exactly the currently claimed Collection's originals and success outcome.</summary>
    public async Task<string> StoreContextAsync(string effectJson, string contextId, long generation,
        Func<string, string> processCore, Func<string, Task<byte[]?>> loadOriginal, CancellationToken token)
    {
        Opaque(contextId);
        Require(Encoding.UTF8.GetByteCount(effectJson) <= 4 * 1024 * 1024, "INVALID_CONTEXT_EFFECT");
        var effect = Object(effectJson);
        var effectId = Opaque((string?)effect["id"] ?? "");
        Require((string?)effect["kind"] == "store_context" && effectId.StartsWith(contextId + ":", StringComparison.Ordinal),
            "INVALID_CONTEXT_EFFECT");
        var manifest = effect["manifest"]!.AsObject();
        var manifestJson = (string)effect["manifestJson"]!;
        var manifestBytes = Encoding.UTF8.GetBytes(manifestJson);
        var files = new Dictionary<string, (byte[] Bytes, int Limit)>(StringComparer.Ordinal);
        try
        {
            var digest = Hash(manifestBytes);
            Require((string?)effect["manifestSha256"] == digest && (string?)manifest["contextId"] == contextId &&
                (string?)manifest["ownerId"] == OwnerId && Same(Object(manifestJson), manifest), "CONTEXT_BINDING_FAILED");
            var handle = "context-" + digest;
            var descriptor = new JsonObject { ["sha256"] = digest, ["bytes"] = manifestBytes.Length, ["availability"] = "local", ["handle"] = handle };
            var result = new JsonObject { ["type"] = "command_completed", ["effectId"] = effectId, ["success"] = true, ["receiptId"] = handle };
            var outcome = new JsonObject { ["effect"] = effect.DeepClone(), ["event"] = result.DeepClone() };

            (bool Published, bool HasOutcome) InspectPublication()
            {
                token.ThrowIfCancellationRequested();
                RequireContextClaim(contextId, generation, effectId, effect, processCore);
                var committed = ContextOriginalLocked(contextId, generation);
                var previous = ReadCollectionRow("outcome", effectId, contextId, generation);
                if (committed is null)
                {
                    Require(previous is null, "CONTEXT_OUTCOME_CONFLICT");
                    return (false, false);
                }
                Require(Same(committed, descriptor) && (previous is null || Same(previous, outcome)), "CONTEXT_ORIGINAL_CONFLICT");
                return (true, previous is not null);
            }

            var published = ReadTransaction(InspectPublication);
            if (published.HasOutcome) return Canonical(result);
            if (published.Published)
            {
                // A retry may carry a new effect id for the same already protected manifest.
                return Write(() =>
                {
                    var current = InspectPublication();
                    Require(current.Published, "CONTEXT_ORIGINAL_MISSING");
                    if (!current.HasOutcome) PutObject("outcome", effectId, contextId, 1, outcome);
                    token.ThrowIfCancellationRequested();
                    return Canonical(result);
                }, reservationCount: 1);
            }
            // The claim's validated Core state defines the admitted member lengths and image budget.
            var audio = manifest["audio"]!.AsArray().Select(asset => (Asset: asset, Limit: DefaultProtectedPayloadBytes));
            var images = manifest["images"]!.AsArray().Select(image => (Asset: image!["asset"], Limit: MaxContextImageBytes));
            foreach (var (asset, limit) in audio.Concat(images))
            {
                token.ThrowIfCancellationRequested();
                var member = asset!.AsObject();
                var memberHandle = Opaque((string)member["handle"]!);
                var length = (long)member["bytes"]!;
                var expectedSha = (string)member["sha256"]!;
                Require(memberHandle != handle, "CONTEXT_ORIGINAL_CONFLICT");
                Require(length > 0 && length <= limit, "CONTEXT_MEMBER_SIZE_UNSUPPORTED");
                if (!files.TryGetValue(memberHandle, out var owned))
                {
                    var provided = await loadOriginal(memberHandle);
                    token.ThrowIfCancellationRequested();
                    Require(provided is not null && provided.LongLength == length, "CONTEXT_MEMBER_MISMATCH");
                    owned = (provided!.ToArray(), limit);
                    files.Add(memberHandle, owned);
                }
                Require(owned.Bytes.LongLength == length && Hash(owned.Bytes) == expectedSha, "CONTEXT_MEMBER_MISMATCH");
            }

            return Write(() =>
            {
                var current = InspectPublication();
                if (current.HasOutcome) return Canonical(result);
                if (!current.Published)
                {
                    Require(SourceMetadataLocked(contextId) is null, "CONTEXT_SOURCE_ALREADY_EXISTS");
                    foreach (var (memberHandle, file) in files)
                    {
                        token.ThrowIfCancellationRequested();
                        Stage(contextId, memberHandle, file.Bytes, file.Limit);
                    }
                    Stage(contextId, handle, manifestBytes);
                    PutObject("context_manifest", contextId, contextId, 1, descriptor);
                }
                PutObject("outcome", effectId, contextId, 1, outcome);
                token.ThrowIfCancellationRequested();
                return Canonical(result);
            }, reservationCount: 2 * (files.Count + 1) + 2);
        }
        finally
        {
            foreach (var file in files.Values) CryptographicOperations.ZeroMemory(file.Bytes);
            CryptographicOperations.ZeroMemory(manifestBytes);
        }
    }

    private bool ContextRemoved(string contextId) => TombstoneLocked(contextId) is not null ||
        (SourceMetadataLocked(contextId) is { } current && Removed(current.Source));

    private JsonObject? ContextOriginalLocked(string id, long generation)
    {
        var original = ReadCollectionRow("context_manifest", id, id, generation);
        if (original is null) return null;
        var descriptor = RequireOriginalDescriptor(id, original, generation);
        Require(File.Exists(MediaFile(descriptor.Id)), "CONTEXT_ORIGINAL_MISSING");
        return original;
    }

    private JsonObject? ReadCollectionRow(string kind, string id, string contextId, long generation)
    {
        var row = Stored(kind, id);
        if (row is null) return null;
        Require(row.Source == contextId && row.Generation == generation, "FOREIGN_JOURNAL");
        return Object(Encoding.UTF8.GetString(Unseal(row)));
    }

    private bool IsCollectionState(JsonNode? state, string contextId) => state is JsonObject && state["source"] is null &&
        (string?)state["spec"]?["runId"] == contextId && (string?)state["spec"]?["ownerId"] == OwnerId &&
        state["spec"]?["audioAllowed"] is JsonValue value && value.TryGetValue<bool>(out _);

    private void RequireContextClaim(string id, long generation, string effectId, JsonObject effect, Func<string, string> processCore)
    {
        CheckGeneration(generation);
        RequireSearchReady();
        CryptographicOperations.ZeroMemory(keys.Key(ActiveKey, false));
        Require(!ContextRemoved(id), "SOURCE_REMOVED");
        var state = ReadCollectionRow("journal", id, id, generation)?["state"];
        var claim = ReadCollectionRow("claim", effectId, id, generation);
        Require(IsCollectionState(state, id) && (string?)claim?["runId"] == id && Same(claim?["effect"], effect) &&
            Same(state?["pending"], effect), "UNCLAIMED_CONTEXT");
        var validation = processCore(new JsonObject
        {
            ["schemaVersion"] = 1, ["operation"] = "collection_withhold_view", ["state"] = state!.DeepClone()
        }.ToJsonString(JsonOptions));
        Require((bool?)Object(validation)["ok"] == true, "INVALID_CONTEXT_STATE");
    }
}
