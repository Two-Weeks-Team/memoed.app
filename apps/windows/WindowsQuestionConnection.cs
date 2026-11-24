using Microsoft.Win32;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json.Nodes;

namespace Memoed.Windows;

internal sealed class WindowsQuestionConnection : IQuestionGateway, IDisposable
{
    private const string Root = @"SOFTWARE\Memoed\QuestionWorkspace";
    private const string KeyName = "Memoed Windows Product Requester v1";
    private readonly ECDsaCng signer;
    private readonly RelayAuthorityClient authority;
    private readonly CompanionBridge bridge;
    private readonly byte[] key = RandomNumberGenerator.GetBytes(32);
    internal QuestionRegistration Registration { get; }
    internal string Code => RelayCipher.Encode(key);
    internal QuestionHost Host => Registration.Host(this);

    internal static QuestionRegistration ReadRegistration()
    {
        using var entry = Registry.LocalMachine.OpenSubKey(Root);
        return QuestionRegistration.ReadRegistered(entry?.GetValue("RegistrationJson") as string ??
            throw new InvalidOperationException("QUESTION_WORKSPACE_NOT_REGISTERED"));
    }

    internal static ECDsaCng OpenKey()
    {
        using var native = CngKey.Exists(KeyName) ? CngKey.Open(KeyName) : CngKey.Create(CngAlgorithm.ECDsaP256, KeyName,
            new CngKeyCreationParameters { ExportPolicy = CngExportPolicies.None, KeyUsage = CngKeyUsages.Signing });
        return new ECDsaCng(native);
    }

    internal WindowsQuestionConnection()
    {
        Registration = ReadRegistration();
        // Validate the independently installed credential binding before launching Chrome.
        _ = Credentials(Registration);
        signer = OpenKey();
        authority = new RelayAuthorityClient(Registration.Authority, Registration.Owner, Registration.Workspace, Registration.Session, signer,
            cancellation => {
                cancellation.ThrowIfCancellationRequested();
                RequireCurrentRegistration();
                return Task.FromResult(Credentials(Registration));
            });
        bridge = new CompanionBridge(authority, Registration.Chrome);
    }

    internal void OpenChrome()
    {
        RequireCurrentRegistration();
        _ = Credentials(Registration);
        CompanionBridge.OpenChrome(Registration.Chrome);
    }

    private void RequireCurrentRegistration()
    {
        if (ReadRegistration().Fingerprint != Registration.Fingerprint) throw new InvalidOperationException("QUESTION_REGISTRATION_CHANGED");
    }
    public Task<JsonObject> Control(JsonObject command, CancellationToken token) => authority.ExecuteAsync(command, token);
    public Task<JsonObject> Verify(JsonObject command, CancellationToken token) => authority.VerifyQuestionAsync(command, token);
    public Task<JsonObject> Relay(JsonObject effect, JsonObject claim, CancellationToken token) => bridge.RunAsync(effect, claim, key, token);

    public void Dispose()
    {
        authority.Dispose();
        signer.Dispose();
        CryptographicOperations.ZeroMemory(key);
    }

    private static (string Auth, string AppCheck) Credentials(QuestionRegistration registration)
    {
        if (!CredRead(registration.CredentialTarget, 1, 0, out var raw))
            throw new InvalidOperationException("QUESTION_SIGN_IN_REQUIRED");
        try
        {
            var credential = Marshal.PtrToStructure<NativeCredential>(raw);
            if (credential.Size is 0 or > 32_768 || credential.Blob == IntPtr.Zero) throw new InvalidDataException();
            byte[] bytes = new byte[credential.Size];
            try
            {
                Marshal.Copy(credential.Blob, bytes, 0, bytes.Length);
                return registration.ReadBoundCredential(JsonNode.Parse(bytes)!.AsObject(), DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            }
            finally { CryptographicOperations.ZeroMemory(bytes); }
        }
        finally { CredFree(raw); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeCredential
    {
        internal uint Flags, Type;
        internal IntPtr Target, Comment;
        internal System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        internal uint Size;
        internal IntPtr Blob;
        internal uint Persist, AttributeCount;
        internal IntPtr Attributes, TargetAlias, UserName;
    }

    [DllImport("Advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CredRead(string target, uint type, uint flags, out IntPtr credential);
    [DllImport("Advapi32.dll")]
    private static extern void CredFree(IntPtr buffer);
}
