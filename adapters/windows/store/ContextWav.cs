using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Memoed.Store;

public sealed partial class ProtectedStore
{
    // The Core audio_gate transport limit for a complete RIFF/PCM original.
    private const int MaxContextWavBytes = 1024 * 1024;
    private const string InspectWav = """{"schemaVersion":1,"operation":"audio_gate","wav":[]}""";

    private sealed record SelectedContextWav(OriginalIdentity Manifest, OriginalIdentity Audio,
        JsonObject Member, JsonObject Target, byte[] Bytes);

    /// <summary>Opens a single acquired WAV and its half-open ContextSet interval.</summary>
    public (string Response, byte[]? Original) ResolveContextWavOriginal(string accessJson, string cardJson,
        Func<string, string> processCore, Func<string, byte[], string> processOriginal)
    {
        ArgumentNullException.ThrowIfNull(processOriginal);
        var selection = ParseOriginalRequest(accessJson, cardJson);
        var snapshot = WithCurrentOriginal<(string Response, SelectedContextWav? Selected)>(selection, processCore,
            response => (response, null), current => SelectContextWav(selection.Id, current, processOriginal));
        if (snapshot.Selected is not { } selected) return (snapshot.Response, null);

        bool returned = false;
        try
        {
            var audio = Object(processOriginal(InspectWav, selected.Bytes));
            long duration = (long)selected.Target["endMs"]! - (long)selected.Target["startMs"]!;
            bool exactSamples = (bool?)audio["ok"] == true && (long?)audio["result"]?["sampleCount"] == duration * 16;
            var opened = WithCurrentOriginal<(string Response, byte[]? Original)>(selection, processCore, response => (response, null), current =>
            {
                var root = ContextWavManifest(selection.Id, current);
                if (root is null) return (OriginalStatus("unverified_anchor"), null);
                var manifest = RequireOriginalDescriptor(selection.Id, root, current.Generation);
                var member = RequireOriginalDescriptor(selection.Id, selected.Member, current.Generation);
                if (DescribeOriginal(manifest, root) != selected.Manifest || DescribeOriginal(member, selected.Member) != selected.Audio)
                    return (OriginalStatus("stale"), null);
                if (!File.Exists(MediaFile(manifest.Id)) || !File.Exists(MediaFile(member.Id))) return (OriginalStatus("missing"), null);
                if (!exactSamples) return (OriginalStatus("unverified_anchor"), null);
                var response = new JsonObject
                {
                    ["schemaVersion"] = 1, ["ok"] = true,
                    ["result"] = new JsonObject { ["status"] = "local", ["target"] = selected.Target.DeepClone() }
                }.ToJsonString(JsonOptions);
                return (response, selected.Bytes);
            });
            returned = opened.Original is not null;
            return opened;
        }
        finally { if (!returned) CryptographicOperations.ZeroMemory(selected.Bytes); }
    }

    private JsonObject? ContextWavManifest(string id, CurrentOriginal current)
    {
        if ((string?)current.Result["status"] != "verification_required" || (string?)current.Source["kind"] != "capture" ||
            (string?)current.Source["content"]?["anchor"]?["kind"] != "audio") return null;
        var marker = ReadCollectionRow("context_manifest", id, id, current.Generation);
        if (marker is null) return null;
        Require(Same(marker, current.Source["original"]), "CONTEXT_BINDING_FAILED");
        return marker;
    }

    private (string Response, SelectedContextWav? Selected) SelectContextWav(string id, CurrentOriginal current,
        Func<string, byte[], string> processOriginal)
    {
        var root = ContextWavManifest(id, current);
        if (root is null) return (OriginalStatus("unverified_anchor"), null);
        var manifest = RequireOriginalDescriptor(id, root, current.Generation);
        var manifestIdentity = DescribeOriginal(manifest, root);
        if (!File.Exists(MediaFile(manifest.Id))) return (OriginalStatus("missing"), null);
        string response;
        var bytes = ReadBoundedOriginal(manifest, root, MaxTextOriginalBytes);
        try { response = processOriginal(current.Request, bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
        var verified = Object(response);
        if ((bool?)verified["ok"] != true) return (response, null);
        var selected = verified["result"]!.AsObject();
        if ((string?)selected["status"] != "context_member_required" || (string?)selected["mimeType"] != "audio/wav" ||
            selected["pendingTarget"] is not JsonObject target || (string?)target["kind"] != "context_audio" ||
            (long?)selected["bytes"] is not (> 0 and <= MaxContextWavBytes)) return (OriginalStatus("unverified_anchor"), null);
        var member = RequireOriginalDescriptor(id, selected, current.Generation);
        var memberIdentity = DescribeOriginal(member, selected);
        if (!File.Exists(MediaFile(member.Id))) return (OriginalStatus("missing"), null);
        var wav = ReadBoundedOriginal(member, selected, MaxContextWavBytes);
        if (Hash(wav) != memberIdentity.Sha256)
        {
            CryptographicOperations.ZeroMemory(wav);
            throw new InvalidOperationException("ORIGINAL_INTEGRITY_FAILED");
        }
        return (current.Response, new SelectedContextWav(manifestIdentity, memberIdentity, selected, target, wav));
    }
}
