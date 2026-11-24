using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal static class MemorySource
{
    internal static byte[] TextBytes(string text)
    {
        if (string.IsNullOrWhiteSpace(text) || Encoding.UTF8.GetByteCount(text) > 32_768 || text.Contains('\0'))
            throw new InvalidDataException();
        return Encoding.UTF8.GetBytes(text);
    }

    internal static Task CorrectTextAsync(JsonObject source, string text, long now, Action beforeSave, Func<JsonObject, Task> save)
    {
        CryptographicOperations.ZeroMemory(TextBytes(text));
        if ((string?)source["kind"] is not ("note" or "web")) throw new InvalidOperationException();
        var mutation = new JsonObject { ["type"] = "correct_text", ["body"] = text,
            ["recordedAtMs"] = Math.Max((long)source["recordedAtMs"]!, now) };
        beforeSave();
        return save(mutation);
    }

    internal static JsonObject Describe(string owner, string id, string kind, byte[] bytes, long recordedAtMs, bool reference, string? text)
    {
        string hash = Convert.ToHexStringLower(SHA256.HashData(bytes));
        JsonObject? content = text is null ? null : new JsonObject {
            ["schemaVersion"] = 1, ["contentRevision"] = 1, ["purpose"] = reference ? "reference" : "own_record",
            ["originalSha256"] = hash, ["body"] = text, ["method"] = "original_text", ["methodVersion"] = "utf8-v1",
            ["anchor"] = new JsonObject { ["kind"] = "text", ["startByte"] = 0, ["endByte"] = bytes.Length },
        };
        return new JsonObject {
            ["schemaVersion"] = 1, ["id"] = id, ["ownerId"] = owner, ["kind"] = kind,
            ["origin"] = reference ? "unknown_import" : "own_capture", ["isSample"] = false, ["status"] = "active",
            ["uploadStatus"] = "pending", ["rowRevision"] = 1, ["contentRevision"] = 1, ["sourceEpoch"] = 1,
            ["original"] = new JsonObject { ["sha256"] = hash, ["bytes"] = bytes.Length, ["availability"] = "local", ["handle"] = id },
            ["content"] = content, ["correction"] = null, ["sourceDeclaredAt"] = null,
            ["firstObservedAtMs"] = recordedAtMs, ["recordedAtMs"] = recordedAtMs,
        };
    }
}
