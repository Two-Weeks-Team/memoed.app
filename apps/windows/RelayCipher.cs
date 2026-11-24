using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal static class RelayCipher
{
    private const int TagSize = 16;
    internal const int MaximumCiphertext = 44 * 1024;
    private static readonly string[] BindingFields = ["ownerId", "workspaceId", "requesterId", "requesterSessionId", "origin",
        "companionOrigin", "companionSessionId", "runId", "effectId", "effectSha256", "payloadSha256", "nonce"];

    internal static string Encode(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    internal static byte[] Decode(string value, int min, int max)
    {
        if (value.Length > (max * 4 + 2) / 3 || value.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '-' and not '_'))
            throw new InvalidDataException();
        var bytes = Convert.FromBase64String(value.Replace('-', '+').Replace('_', '/') + new string('=', (4 - value.Length % 4) % 4));
        if (bytes.Length >= min && bytes.Length <= max && Encode(bytes) == value) return bytes;
        CryptographicOperations.ZeroMemory(bytes);
        throw new InvalidDataException();
    }

    private static byte[] Binding(JsonObject capability, string direction)
    {
        if (direction is not ("request" or "result")) throw new ArgumentException(nameof(direction));
        string[] fields = ["memoed-windows-mailbox@1", direction, .. BindingFields.Select(field => (string)capability[field]!)];
        return JsonSerializer.SerializeToUtf8Bytes(fields, RelayAuthorityClient.WireOptions);
    }

    internal static JsonObject Seal(byte[] key, JsonObject capability, string direction, byte[] message)
    {
        if (key.Length != 32 || message.Length is 0 or > MaximumCiphertext - TagSize) throw new InvalidDataException();
        var iv = RandomNumberGenerator.GetBytes(12);
        var encrypted = new byte[message.Length + TagSize];
        using var aes = new AesGcm(key, TagSize);
        aes.Encrypt(iv, message, encrypted.AsSpan(0, message.Length), encrypted.AsSpan(message.Length), Binding(capability, direction));
        return new() { ["version"] = 1, ["iv"] = Encode(iv), ["ciphertext"] = Encode(encrypted) };
    }

    internal static byte[] Open(byte[] key, JsonObject capability, string direction, JsonObject envelope)
    {
        if (key.Length != 32 || envelope.Count != 3 || (int?)envelope["version"] != 1
            || envelope["iv"] is not JsonValue ivValue || envelope["ciphertext"] is not JsonValue cipherValue)
            throw new InvalidDataException();
        var iv = Decode(ivValue.GetValue<string>(), 12, 12);
        var encrypted = Decode(cipherValue.GetValue<string>(), TagSize + 1, MaximumCiphertext);
        var message = new byte[encrypted.Length - TagSize];
        try
        {
            using var aes = new AesGcm(key, TagSize);
            aes.Decrypt(iv, encrypted.AsSpan(0, message.Length), encrypted.AsSpan(message.Length), message, Binding(capability, direction));
            return message;
        }
        catch { CryptographicOperations.ZeroMemory(message); throw; }
    }
}
