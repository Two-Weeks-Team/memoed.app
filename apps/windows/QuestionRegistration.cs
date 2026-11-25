using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal sealed class QuestionRegistration
{
    internal Uri Authority { get; }
    internal Uri Chrome { get; }
    internal string Owner { get; }
    internal string Workspace { get; }
    internal string Requester { get; }
    internal string Session { get; }
    internal JsonObject Profile { get; }
    internal string EvidenceId { get; }
    internal QuestionPolicy Plan { get; }
    internal QuestionPolicy Explain { get; }
    internal string Fingerprint { get; }
    internal string CredentialTarget => "Memoed/WindowsQuestion/" + QuestionWire.Hash(new JsonArray(Authority.AbsoluteUri, Chrome.AbsoluteUri, Workspace, Owner, Requester, Session));

    private QuestionRegistration(JsonObject registration)
    {
        Fingerprint = QuestionWire.Hash(registration);
        Authority = Https(QuestionWire.Text(registration, "authority"));
        Chrome = Https(QuestionWire.Text(registration, "chrome"));
        if (Authority.AbsolutePath != "/v0/authority" || Authority.GetLeftPart(UriPartial.Authority) != Chrome.GetLeftPart(UriPartial.Authority))
            throw new InvalidDataException("QUESTION_REGISTERED_ORIGIN");
        Owner = Id(registration, "ownerId");
        Workspace = Id(registration, "workspaceId");
        Requester = Id(registration, "requesterId");
        Session = Id(registration, "requesterSessionId");
        Profile = registration["modelProfile"]!.AsObject();
        EvidenceId = Id(registration, "dispatchEvidenceId");
        Plan = Policy(registration["plan"]!);
        Explain = Policy(registration["explain"]!);
    }

    internal static QuestionRegistration ReadRegistered(string settings) => new(JsonNode.Parse(settings)!.AsObject());

    internal void RequireBinding(JsonObject account)
    {
        if (Https(QuestionWire.Text(account, "authority")).AbsoluteUri != Authority.AbsoluteUri ||
            Https(QuestionWire.Text(account, "chrome")).AbsoluteUri != Chrome.AbsoluteUri ||
            QuestionWire.Text(account, "workspaceId") != Workspace || QuestionWire.Text(account, "ownerId") != Owner ||
            QuestionWire.Text(account, "requesterId") != Requester || QuestionWire.Text(account, "requesterSessionId") != Session)
            throw new InvalidDataException("QUESTION_REGISTRATION_MISMATCH");
    }

    internal (string Auth, string AppCheck) ReadBoundCredential(JsonObject account, long now)
    {
        RequireBinding(account);
        if ((long?)account["expiresAtMs"] is not { } expires || now >= expires)
            throw new InvalidOperationException("QUESTION_SIGN_IN_REQUIRED");
        string auth = QuestionWire.Text(account, "auth"), appCheck = QuestionWire.Text(account, "appCheck");
        if (auth.Length is < 1 or > 8192 || appCheck.Length is < 1 or > 8192 ||
            auth.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '.' and not '_' and not '-') ||
            appCheck.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not '.' and not '_' and not '-'))
            throw new InvalidDataException("QUESTION_CREDENTIAL_FORMAT");
        return (auth, appCheck);
    }

    internal QuestionHost Host(IQuestionGateway gateway) => new(Owner, Workspace, Requester, Profile, EvidenceId, Plan, Explain, Fingerprint, gateway);

    private static string Id(JsonNode node, string name)
    {
        string value = QuestionWire.Text(node, name);
        return QuestionWire.IsId(value) && value.Length <= 128 ? value : throw new InvalidDataException();
    }

    private static QuestionPolicy Policy(JsonNode value)
    {
        string digest = QuestionWire.Text(value, "digest");
        if (digest.Length != 64 || digest.Any(c => c is not (>= '0' and <= '9' or >= 'a' and <= 'f'))) throw new InvalidDataException();
        return new QuestionPolicy(Id(value, "id"), digest);
    }

    private static Uri Https(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps || uri.UserInfo.Length != 0 ||
            uri.Query.Length != 0 || uri.Fragment.Length != 0 || uri.IsLoopback)
            throw new InvalidDataException("QUESTION_REGISTERED_HTTPS_REQUIRED");
        return uri;
    }
}
