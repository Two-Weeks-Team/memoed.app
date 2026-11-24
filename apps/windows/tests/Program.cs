using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Memoed.Windows;

if (args is ["--relay-probe"])
{
    var input = JsonNode.Parse(await Console.In.ReadToEndAsync())!.AsObject();
    using var signer = ECDsa.Create();
    var privateKey = RelayCipher.Decode((string)input["syntheticPkcs8"]!, 1, 512);
    try { signer.ImportPkcs8PrivateKey(privateKey, out _); }
    finally { CryptographicOperations.ZeroMemory(privateKey); }
    using var relay = new RelayAuthorityClient(new Uri((string)input["endpoint"]!), (string)input["owner"]!, (string)input["workspace"]!,
        (string)input["session"]!, signer, _ => Task.FromResult(((string)input["auth"]!, "synthetic-app-check")));
    var response = await relay.ExecuteAsync(input["command"]!.AsObject(), CancellationToken.None);
    Console.WriteLine(response.ToJsonString());
    return;
}

var vector = JsonNode.Parse(File.ReadAllText(args[0]))!.AsObject();
var questionApproval = await QuestionJourneyChecks.RunAsync();
if (args.Length > 2) File.WriteAllText(args[2], questionApproval.ToJsonString());
var capability = vector["capability"]!.AsObject();
var envelope = vector["envelope"]!.AsObject();
var key = RelayCipher.Decode((string)vector["key"]!, 32, 32);
var expected = vector["message"];
int checks = 0;

void Check(bool condition, string reason)
{
    if (!condition) throw new InvalidOperationException(reason);
    checks++;
}

void Reject(Action action, string reason)
{
    try { action(); }
    catch (Exception error) when (error is CryptographicException or InvalidDataException or FormatException)
    {
        checks++;
        return;
    }
    throw new InvalidOperationException(reason);
}

try
{
    Check(JsonNode.DeepEquals(JsonNode.Parse(RelayCipher.Open(key, capability, "request", envelope)), expected), "fixture decryption");
    Reject(() => RelayCipher.Open(key, capability, "result", envelope), "direction replay");
    var moved = capability.DeepClone().AsObject();
    moved["effectId"] = "effect-other";
    Reject(() => RelayCipher.Open(key, moved, "request", envelope), "effect substitution");
    Reject(() => RelayCipher.Open(RandomNumberGenerator.GetBytes(32), capability, "request", envelope), "wrong key");
    moved = envelope.DeepClone().AsObject();
    moved["unexpected"] = "malformed";
    Reject(() => RelayCipher.Open(key, capability, "request", moved), "unexpected envelope field");
    Reject(() => RelayCipher.Seal(key, capability, "request", new byte[44 * 1024]), "oversize envelope");
    var result = RelayCipher.Seal(key, capability, "result", System.Text.Encoding.UTF8.GetBytes(expected!.ToJsonString()));
    Check(JsonNode.DeepEquals(JsonNode.Parse(RelayCipher.Open(key, capability, "result", result)), expected), ".NET round trip");
    foreach (var (kind, text, reference) in new[] { ("note", "합성 Memoed", false), ("web", "Reference", true),
        ("photo", (string?)null, false), ("audio", (string?)null, false) })
    {
        var bytes = text is null ? new byte[] { 1, 2, 3 } : MemorySource.TextBytes(text);
        var source = MemorySource.Describe("test-owner", "test-source", kind, bytes, 1800000000000, reference, text);
        var mutation = new JsonObject { ["type"] = "ingest", ["source"] = source };
        var begin = new JsonObject { ["operation"] = "source_begin", ["schemaVersion"] = 1,
            ["spec"] = new JsonObject { ["runId"] = "capture-fixture", ["clockDomain"] = "synthetic-clock", ["startedAtMs"] = 20,
                ["stopAtMs"] = 1020, ["mutation"] = mutation } };
        var core = JsonNode.Parse(MemoedCore.ProcessText(begin.ToJsonString()));
        Check((bool?)core?["ok"] == true, $"actual native Core rejected {kind}: {core?["error"]}");
    }
    Reject(() => MemorySource.TextBytes(""), "empty note");
    Reject(() => MemorySource.TextBytes(new string('한', 11_000)), "multi-byte oversize note");
    var claim = new JsonObject { ["operation"] = "claim_dispatch", ["idempotencyKey"] = "fixture", ["scopeId"] = "scope",
        ["runId"] = "run", ["reservationId"] = "reservation", ["receiptId"] = "receipt", ["effectId"] = "effect",
        ["effectSha256"] = new string('a', 64), ["payloadSha256"] = new string('b', 64), ["policyDigest"] = new string('c', 64) };
    RelayClaim.ValidateTextClaim(claim, "invoke_sdk");
    checks++;
    claim["prompt"] = "raw text that cannot leave in an authority claim";
    Reject(() => RelayClaim.ValidateTextClaim(claim, "invoke_sdk"), "unexpected plaintext claim field");
    File.WriteAllText(args[1], result.ToJsonString());
    Console.WriteLine($"{checks} Windows protocol and native ABI synthetic checks passed");
}
finally { CryptographicOperations.ZeroMemory(key); }
