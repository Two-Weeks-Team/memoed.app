using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal sealed class RelayAuthorityClient : IDisposable
{
    internal static readonly JsonSerializerOptions WireOptions = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly HttpClient http;
    private readonly Uri endpoint;
    private readonly Func<CancellationToken, Task<(string Auth, string AppCheck)>> credentials;
    private readonly ECDsa signer;
    private readonly string owner, workspace, session;

    internal RelayAuthorityClient(Uri endpoint, string owner, string workspace, string session, ECDsa signer,
        Func<CancellationToken, Task<(string Auth, string AppCheck)>> credentials)
    {
        if (!endpoint.IsAbsoluteUri || endpoint.AbsolutePath != "/v0/authority" || endpoint.Query.Length != 0
            || endpoint.UserInfo.Length != 0 || endpoint.Fragment.Length != 0
            || (endpoint.Scheme != Uri.UriSchemeHttps && !(endpoint.Scheme == Uri.UriSchemeHttp && endpoint.Host == "127.0.0.1")))
            throw new InvalidDataException();
        this.endpoint = endpoint;
        this.owner = owner;
        this.workspace = workspace;
        this.session = session;
        this.signer = signer;
        this.credentials = credentials;
        http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = !endpoint.IsLoopback })
        {
            Timeout = TimeSpan.FromSeconds(8),
            MaxResponseContentBufferSize = 65_536,
        };
    }

    internal async Task<JsonObject> ExecuteAsync(JsonObject command, CancellationToken cancellation)
        => await ExecuteAtAsync(endpoint, command, cancellation);

    internal async Task<JsonObject> VerifyQuestionAsync(JsonObject command, CancellationToken cancellation)
    {
        if ((string?)command["operation"] is not ("question_scope_ready" or "question_verify_measurement" or "question_verify_invocation"))
            throw new InvalidDataException();
        if (endpoint.Scheme != Uri.UriSchemeHttps) throw new InvalidDataException();
        return await ExecuteAtAsync(new Uri(endpoint, "/v0/windows-question-verification"), command, cancellation);
    }

    private async Task<JsonObject> ExecuteAtAsync(Uri destination, JsonObject command, CancellationToken cancellation)
    {
        command["workspaceId"] = workspace;
        var body = JsonSerializer.SerializeToUtf8Bytes(command, WireOptions);
        var authorization = await credentials(cancellation);
        var challenge = await SendAsync(endpoint, JsonSerializer.SerializeToUtf8Bytes(new JsonObject {
            ["operation"] = "issue_device_challenge", ["workspaceId"] = workspace, ["sessionId"] = session, ["role"] = "requester",
        }, WireOptions), authorization, null, cancellation);
        var fields = new JsonObject {
            ["ownerId"] = owner, ["workspaceId"] = workspace, ["role"] = "requester", ["sessionId"] = session,
            ["generation"] = challenge["generation"]!.DeepClone(), ["keyId"] = challenge["keyId"]!.DeepClone(),
            ["nonce"] = challenge["nonce"]!.DeepClone(), ["bodySha256"] = Convert.ToHexStringLower(SHA256.HashData(body)),
            ["issuedAtMs"] = challenge["issuedAtMs"]!.DeepClone(), ["expiresAtMs"] = challenge["expiresAtMs"]!.DeepClone(),
            ["explicitRequest"] = (string?)command["operation"] is "question_scope_ready" or "acquire_lease" or "register_scope" or "issue_capability" or "mailbox_post",
        };
        var signed = new JsonArray("memoed-pair-proof@1");
        foreach (var field in fields) signed.Add(field.Value!.DeepClone());
        fields["signature"] = RelayCipher.Encode(signer.SignData(JsonSerializer.SerializeToUtf8Bytes(signed, WireOptions),
            HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
        return await SendAsync(destination, body, authorization, RelayCipher.Encode(JsonSerializer.SerializeToUtf8Bytes(fields, WireOptions)), cancellation);
    }

    private async Task<JsonObject> SendAsync(Uri destination, byte[] body, (string Auth, string AppCheck) credentials, string? proof, CancellationToken cancellation)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, destination) { Content = new ByteArrayContent(body) };
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", credentials.Auth);
        request.Headers.Add("x-firebase-appcheck", credentials.AppCheck);
        if (proof is not null) request.Headers.Add("x-memoed-requester-proof", proof);
        using var response = await http.SendAsync(request, cancellation);
        if (response.StatusCode != HttpStatusCode.OK) throw new InvalidOperationException("RELAY_REJECTED");
        var bytes = await response.Content.ReadAsByteArrayAsync(cancellation);
        if (bytes.Length > 65_536) throw new InvalidDataException();
        return JsonNode.Parse(bytes)?["result"]?.AsObject() ?? throw new InvalidDataException();
    }

    public void Dispose() => http.Dispose();
}
