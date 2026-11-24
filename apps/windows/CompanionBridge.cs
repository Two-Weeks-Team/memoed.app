using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal sealed class CompanionBridge(RelayAuthorityClient relay, Uri page)
{
    internal async Task<JsonObject> RunAsync(JsonObject effect, JsonObject claim, byte[] key, CancellationToken cancellation)
    {
        string? nonce = null;
        bool accepted = false;
        byte[]? message = null;
        try
        {
            // This UI transfers a reviewed text effect. Source media is not silently attached.
            if (effect["request"] is not JsonObject request || request["media"] is not null ||
                (string?)request["mode"] == "only_on_device" || (string?)effect["kind"] is not ("measure_input" or "invoke_sdk"))
                throw new InvalidDataException();
            RelayClaim.ValidateTextClaim(claim, (string?)effect["kind"]);
            message = JsonSerializer.SerializeToUtf8Bytes(effect, RelayAuthorityClient.WireOptions);
            if (key.Length != 32 || message.Length > RelayCipher.MaximumCiphertext - 16) throw new InvalidDataException();
            var issued = await relay.ExecuteAsync(new JsonObject { ["operation"] = "issue_capability", ["claim"] = claim.DeepClone() }, cancellation);
            var capability = issued["capability"]?.AsObject() ?? throw new InvalidOperationException("RELAY_NO_CAPABILITY");
            if ((string?)capability["context"] != "windows_runtime" || (string?)capability["effectId"] != (string?)effect["id"]
                || (string?)capability["kind"] != (string?)effect["kind"] || (string?)capability["companionOrigin"] != page.GetLeftPart(UriPartial.Authority)
                || (string?)capability["effectSha256"] != (string?)claim["effectSha256"])
                throw new InvalidDataException();
            nonce = (string)capability["nonce"]!;
            var envelope = RelayCipher.Seal(key, capability, "request", message);
            CryptographicOperations.ZeroMemory(message);
            message = null;
            var queued = await relay.ExecuteAsync(new JsonObject { ["operation"] = "mailbox_post",
                ["capability"] = capability.DeepClone(), ["envelope"] = envelope }, cancellation);
            if (State(queued) != "queued") throw new InvalidOperationException("RELAY_NOT_QUEUED");
            long expires = (long)queued["expiresAtMs"]!;
            var elapsed = Stopwatch.StartNew();
            while (elapsed.Elapsed < TimeSpan.FromMinutes(5) && DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() < expires)
            {
                cancellation.ThrowIfCancellationRequested();
                string? status = State(await relay.ExecuteAsync(Command("mailbox_poll", nonce), cancellation));
                if (status == "closed") break;
                if (status == "ready")
                {
                    var result = await relay.ExecuteAsync(Command("mailbox_accept", nonce), cancellation);
                    if (State(result) != "accepted") throw new InvalidOperationException("RELAY_RETURN_UNAVAILABLE");
                    cancellation.ThrowIfCancellationRequested();
                    if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= expires) throw new InvalidOperationException("RELAY_RETURN_EXPIRED");
                    var bytes = RelayCipher.Open(key, capability, "result", result["envelope"]!.AsObject());
                    try
                    {
                        var outcome = JsonNode.Parse(bytes)!.AsObject();
                        if ((string?)outcome["envelope"]?["effectId"] != (string?)effect["id"])
                            throw new InvalidDataException();
                        cancellation.ThrowIfCancellationRequested();
                        if (elapsed.Elapsed >= TimeSpan.FromMinutes(5) || DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= expires)
                            throw new InvalidOperationException("RELAY_RETURN_EXPIRED");
                        accepted = true;
                        return outcome;
                    }
                    finally { CryptographicOperations.ZeroMemory(bytes); }
                }
                await Task.Delay(1250, cancellation);
            }
            throw new InvalidOperationException("RELAY_RETURN_UNAVAILABLE");
        }
        finally
        {
            if (message is not null) CryptographicOperations.ZeroMemory(message);
            if (nonce is not null && !accepted)
            {
                using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(4));
                try { await relay.ExecuteAsync(Command("mailbox_cancel", nonce), cleanup.Token); }
                catch (Exception) { /* Server expiry closes a cancel whose receipt was lost. */ }
            }
        }
    }

    internal static void OpenChrome(Uri page)
    {
        if (!page.IsAbsoluteUri || page.Scheme != Uri.UriSchemeHttps || page.UserInfo.Length != 0
            || page.Query.Length != 0 || page.Fragment.Length != 0) throw new InvalidDataException();
        foreach (var location in new[] { Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86, Environment.SpecialFolder.LocalApplicationData })
        {
            string executable = Path.Combine(Environment.GetFolderPath(location), "Google", "Chrome", "Application", "chrome.exe");
            if (!File.Exists(executable)) continue;
            var start = new ProcessStartInfo(executable) { UseShellExecute = false };
            start.ArgumentList.Add(page.AbsoluteUri);
            using var browser = Process.Start(start) ?? throw new InvalidOperationException("CHROME_UNAVAILABLE");
            return;
        }
        throw new InvalidOperationException("CHROME_UNAVAILABLE");
    }

    private static string? State(JsonObject result) => (string?)result["state"];
    private static JsonObject Command(string operation, string nonce) => new() { ["operation"] = operation, ["nonce"] = nonce };
}
