using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Memoed.Store;

public sealed partial class ProtectedStore
{
    // The Core audio_gate transport limit for a complete RIFF/PCM original.
    private const int MaxContextWavBytes = 1024 * 1024;
    private const string InspectWav = """{"schemaVersion":1,"operation":"audio_gate","wav":[]}""";
    private static readonly ContextMemberFormat ContextWav = new("audio", "context_audio", "audio/wav", MaxContextWavBytes);
    private static readonly ContextMemberFormat ContextPng = new("frame", "context_screen", "image/png", WindowsImaging.MaxPngEncodedBytes);

    private sealed record ContextMemberFormat(string AnchorKind, string TargetKind, string MimeType, int ByteLimit);
    private sealed record SelectedContextMember(OriginalIdentity Manifest, OriginalIdentity Original,
        JsonObject Member, JsonObject Target, byte[] Bytes);

    /// <summary>Opens a single acquired WAV and its half-open ContextSet interval.</summary>
    public (string Response, byte[]? Original) ResolveContextWavOriginal(string accessJson, string cardJson,
        Func<string, string> processCore, Func<string, byte[], string> processOriginal) =>
        ResolveContextMemberOriginal(accessJson, cardJson, processCore, processOriginal, ContextWav, (bytes, target) =>
        {
            var audio = Object(processOriginal(InspectWav, bytes));
            long duration = (long)target["endMs"]! - (long)target["startMs"]!;
            return (bool?)audio["ok"] == true && (long?)audio["result"]?["sampleCount"] == duration * 16 ? target : null;
        });

    /// <summary>Opens a single acquired PNG and its separate screen-selection and raster rectangles.</summary>
    public (string Response, byte[]? Original) ResolveContextPngOriginal(string accessJson, string cardJson,
        Func<string, string> processCore, Func<string, byte[], string> processOriginal) =>
        ResolveContextPngOriginal(accessJson, cardJson, processCore, processOriginal, WindowsImaging.PngTarget);

    internal (string Response, byte[]? Original) ResolveContextPngOriginal(string accessJson, string cardJson,
        Func<string, string> processCore, Func<string, byte[], string> processOriginal, Func<byte[], JsonObject, JsonObject?> verify) =>
        ResolveContextMemberOriginal(accessJson, cardJson, processCore, processOriginal, ContextPng, verify);

    /// <summary>Returns the admitted input event from the current protected manifest.</summary>
    public string ResolveContextEventOriginal(string accessJson, string cardJson, Func<string, string> processCore,
        Func<string, byte[], string> processOriginal)
    {
        ArgumentNullException.ThrowIfNull(processOriginal);
        var selection = ParseOriginalRequest(accessJson, cardJson);
        return WithCurrentOriginal(selection, processCore, response => response, current =>
        {
            var root = ReadContextManifest(selection.Id, current, "context_event");
            if (root is null) return OriginalStatus("unverified_anchor");
            var manifest = RequireOriginalDescriptor(selection.Id, root, current.Generation);
            if (!File.Exists(MediaFile(manifest.Id))) return OriginalStatus("missing");
            string response = ResolveContextManifest(current, manifest, root, processOriginal);
            var verified = Object(response);
            if ((bool?)verified["ok"] != true) return response;
            var result = verified["result"];
            return (string?)result?["status"] == "local" && (string?)result?["target"]?["kind"] == "context_event"
                ? response : OriginalStatus("unverified_anchor");
        });
    }

    private (string Response, byte[]? Original) ResolveContextMemberOriginal(string accessJson, string cardJson,
        Func<string, string> processCore, Func<string, byte[], string> processOriginal, ContextMemberFormat format,
        Func<byte[], JsonObject, JsonObject?> verify)
    {
        ArgumentNullException.ThrowIfNull(processOriginal);
        var selection = ParseOriginalRequest(accessJson, cardJson);
        var snapshot = WithCurrentOriginal<(string Response, SelectedContextMember? Selected)>(selection, processCore,
            response => (response, null), current => SelectContextMember(selection.Id, current, processOriginal, format));
        if (snapshot.Selected is not { } selected) return (snapshot.Response, null);

        bool returned = false;
        try
        {
            var target = verify(selected.Bytes, selected.Target);
            var opened = WithCurrentOriginal<(string Response, byte[]? Original)>(selection, processCore, response => (response, null), current =>
            {
                var root = ReadContextManifest(selection.Id, current, format.AnchorKind);
                if (root is null) return (OriginalStatus("unverified_anchor"), null);
                var manifest = RequireOriginalDescriptor(selection.Id, root, current.Generation);
                var member = RequireOriginalDescriptor(selection.Id, selected.Member, current.Generation);
                if (DescribeOriginal(manifest, root) != selected.Manifest || DescribeOriginal(member, selected.Member) != selected.Original)
                    return (OriginalStatus("stale"), null);
                if (!File.Exists(MediaFile(manifest.Id)) || !File.Exists(MediaFile(member.Id))) return (OriginalStatus("missing"), null);
                if (target is null) return (OriginalStatus("unverified_anchor"), null);
                var response = new JsonObject
                {
                    ["schemaVersion"] = 1, ["ok"] = true,
                    ["result"] = new JsonObject { ["status"] = "local", ["target"] = target.DeepClone() }
                }.ToJsonString(JsonOptions);
                return (response, selected.Bytes);
            });
            returned = opened.Original is not null;
            return opened;
        }
        finally { if (!returned) CryptographicOperations.ZeroMemory(selected.Bytes); }
    }

    private JsonObject? ReadContextManifest(string id, CurrentOriginal current, string anchorKind)
    {
        if ((string?)current.Result["status"] != "verification_required" || (string?)current.Source["kind"] != "capture" ||
            (string?)current.Source["content"]?["anchor"]?["kind"] != anchorKind) return null;
        var marker = ReadCollectionRow("context_manifest", id, id, current.Generation);
        if (marker is null) return null;
        Require(Same(marker, current.Source["original"]), "CONTEXT_BINDING_FAILED");
        return marker;
    }

    private string ResolveContextManifest(CurrentOriginal current, Row manifest, JsonObject root, Func<string, byte[], string> processOriginal)
    {
        var bytes = ReadBoundedOriginal(manifest, root, MaxTextOriginalBytes);
        try { return processOriginal(current.Request, bytes); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    private (string Response, SelectedContextMember? Selected) SelectContextMember(string id, CurrentOriginal current,
        Func<string, byte[], string> processOriginal, ContextMemberFormat format)
    {
        var root = ReadContextManifest(id, current, format.AnchorKind);
        if (root is null) return (OriginalStatus("unverified_anchor"), null);
        var manifest = RequireOriginalDescriptor(id, root, current.Generation);
        var manifestIdentity = DescribeOriginal(manifest, root);
        if (!File.Exists(MediaFile(manifest.Id))) return (OriginalStatus("missing"), null);
        string response = ResolveContextManifest(current, manifest, root, processOriginal);
        var verified = Object(response);
        if ((bool?)verified["ok"] != true) return (response, null);
        var selected = verified["result"]!.AsObject();
        if ((string?)selected["status"] != "context_member_required" || (string?)selected["mimeType"] != format.MimeType ||
            selected["pendingTarget"] is not JsonObject target || (string?)target["kind"] != format.TargetKind ||
            (long?)selected["bytes"] is not long length || length <= 0 || length > format.ByteLimit)
            return (OriginalStatus("unverified_anchor"), null);
        var member = RequireOriginalDescriptor(id, selected, current.Generation);
        var memberIdentity = DescribeOriginal(member, selected);
        if (!File.Exists(MediaFile(member.Id))) return (OriginalStatus("missing"), null);
        var raw = ReadBoundedOriginal(member, selected, format.ByteLimit);
        if (Hash(raw) != memberIdentity.Sha256)
        {
            CryptographicOperations.ZeroMemory(raw);
            throw new InvalidOperationException("ORIGINAL_INTEGRITY_FAILED");
        }
        return (current.Response, new SelectedContextMember(manifestIdentity, memberIdentity, selected, target, raw));
    }
}
