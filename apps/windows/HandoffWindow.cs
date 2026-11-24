using System.ComponentModel;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;

namespace Memoed.Windows;

internal sealed class HandoffWindow : Window
{
    private const string KeyName = "Memoed Windows Product Requester v1";
    private readonly PasswordBox admission = new() { MaxLength = 64_000 };
    private readonly TextBox publicKey = new() { IsReadOnly = true };
    private readonly TextBox code = new() { IsReadOnly = true };
    private readonly TextBox outcome = new() { IsReadOnly = true, TextWrapping = TextWrapping.Wrap, MaxHeight = 180,
        VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
    private readonly TextBlock status = new() { TextWrapping = TextWrapping.Wrap };
    private readonly Button execute = new() { Content = "Queue approved text effect", IsEnabled = false };
    private readonly Button launch = new() { Content = "Open companion in Chrome" };
    private readonly Button cancel = new() { Content = "Cancel", IsEnabled = false };
    private ECDsaCng? signer;
    private CancellationTokenSource? operation;
    private JsonObject? reviewed;
    private byte[]? sessionKey;

    internal HandoffWindow()
    {
        Title = "Chrome handoff";
        Width = 560;
        MinWidth = 480;
        Height = 640;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        var panel = new StackPanel { Margin = new Thickness(20) };
        void Add(UIElement element)
        {
            if (element is FrameworkElement frame) frame.Margin = new Thickness(0, 0, 0, 8);
            panel.Children.Add(element);
        }
        Add(new TextBlock { Text = "Windows requester public key" });
        Add(publicKey);
        var intent = new TextBox { MaxLength = 2048 };
        var sign = new Button { Content = "Confirm displayed pairing intent" };
        var signature = new TextBox { IsReadOnly = true };
        Add(new Expander { Header = "Pair this Windows requester", Content = new StackPanel { Children = {
            new TextBlock { Text = "Pairing intent" }, intent, sign, new TextBlock { Text = "Windows confirmation signature" }, signature,
        } } });
        sign.Click += (_, _) => {
            try
            {
                var candidate = JsonNode.Parse(intent.Text)!.AsObject();
                string id = (string)candidate["intentId"]!, fingerprint = (string)candidate["fingerprint"]!, challenge = (string)candidate["challenge"]!;
                long expires = (long)candidate["expiresAtMs"]!;
                if (!Guid.TryParseExact(id, "D", out _) || fingerprint.Length != 64 || !fingerprint.All(Uri.IsHexDigit)
                    || RelayCipher.Decode(challenge, 32, 32).Length != 32 || DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= expires)
                    throw new InvalidDataException();
                var message = new JsonArray("memoed-provisioning@1", "requester", id, fingerprint, challenge, expires);
                signature.Text = RelayCipher.Encode(signer!.SignData(JsonSerializer.SerializeToUtf8Bytes(message, RelayAuthorityClient.WireOptions),
                    HashAlgorithmName.SHA256, DSASignatureFormat.IeeeP1363FixedFieldConcatenation));
            }
            catch (Exception) { signature.Clear(); status.Text = "The pairing intent is invalid or expired."; }
        };
        Add(new TextBlock { Text = "Paste the approved relay invocation from the paired workspace.", TextWrapping = TextWrapping.Wrap });
        Add(admission);
        Add(launch);
        Add(new TextBlock { Text = "Paste this one-time key in Memoed’s same-device Chrome companion.", TextWrapping = TextWrapping.Wrap });
        Add(code);
        Add(execute);
        Add(cancel);
        Add(status);
        Add(outcome);
        Content = new ScrollViewer { Content = panel, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        SourceInitialized += (_, _) => NativeWindowProtection.Exclude(new WindowInteropHelper(this).Handle);
        Loaded += (_, _) => OpenKey();
        launch.Click += (_, _) => Review();
        execute.Click += async (_, _) => await RunAsync();
        cancel.Click += (_, _) => operation?.Cancel();
    }

    private void OpenKey()
    {
        try
        {
            using var key = CngKey.Exists(KeyName) ? CngKey.Open(KeyName) : CngKey.Create(CngAlgorithm.ECDsaP256, KeyName,
                new CngKeyCreationParameters { ExportPolicy = CngExportPolicies.None, KeyUsage = CngKeyUsages.Signing });
            signer = new ECDsaCng(key);
            publicKey.Text = RelayCipher.Encode(signer.ExportSubjectPublicKeyInfo());
        }
        catch (CryptographicException) { status.Text = "The Windows requester key is unavailable."; launch.IsEnabled = false; }
    }

    private void Review()
    {
        ClearInvocation();
        try
        {
            var invocation = JsonNode.Parse(admission.Password)!.AsObject();
            var page = new Uri((string)invocation["companionUrl"]!);
            var effect = invocation["effect"]!.AsObject();
            var claim = invocation["claim"]!.AsObject();
            Uri endpoint = new((string)invocation["endpoint"]!);
            // Bind the credential destination to the HTTPS origin of the paired page.
            if (endpoint.GetLeftPart(UriPartial.Authority) != page.GetLeftPart(UriPartial.Authority)
                || (string?)claim["operation"] is not ("claim_measurement" or "claim_dispatch")
                || (string?)effect["request"]?["mode"] is not ("only_in_cloud" or "prefer_on_device" or "prefer_in_cloud"))
                throw new InvalidDataException();
            CompanionBridge.OpenChrome(page);
            reviewed = invocation;
            sessionKey = RandomNumberGenerator.GetBytes(32);
            code.Text = RelayCipher.Encode(sessionKey);
            execute.IsEnabled = true;
            status.Text = "Queueing sends the reviewed text effect to the paired Chrome session. Your local library stays on this device.";
        }
        catch (Exception) { ClearInvocation(); status.Text = "The paired Chrome session or approved invocation is unavailable."; }
        finally { admission.Clear(); }
    }

    private async Task RunAsync()
    {
        if (reviewed is not { } invocation || sessionKey is not { } key || signer is null || operation is not null) return;
        using var active = new CancellationTokenSource();
        operation = active;
        execute.IsEnabled = launch.IsEnabled = false;
        cancel.IsEnabled = true;
        outcome.Clear();
        status.Text = "Waiting for Chrome. Use its Execute button to authorize the prepared effect.";
        try
        {
            using var relay = new RelayAuthorityClient(new Uri((string)invocation["endpoint"]!), (string)invocation["ownerId"]!,
                (string)invocation["workspaceId"]!, (string)invocation["requesterSessionId"]!, signer,
                _ => Task.FromResult(((string)invocation["auth"]!, (string)invocation["appCheck"]!)));
            var bridge = new CompanionBridge(relay, new Uri((string)invocation["companionUrl"]!));
            var returned = await bridge.RunAsync(invocation["effect"]!.AsObject(), invocation["claim"]!.AsObject(), key, active.Token);
            outcome.Text = returned["envelope"]!.ToJsonString();
            status.Text = ((string?)returned["envelope"]?["type"]) is "sdk_failed" or "input_measurement_failed"
                ? "Chrome returned an execution failure. Check the workspace for the request state."
                : "The encrypted outcome returned as a local draft.";
            Activate();
        }
        catch (OperationCanceledException) { status.Text = "Handoff canceled. An effect already in flight may remain unresolved."; }
        catch (Exception) { status.Text = "The outcome is unavailable. Reopen the workspace to check the request state."; }
        finally
        {
            operation = null;
            cancel.IsEnabled = false;
            launch.IsEnabled = true;
            ClearInvocation();
        }
    }

    private void ClearInvocation()
    {
        code.Clear();
        reviewed = null;
        execute.IsEnabled = false;
        if (sessionKey is not null) CryptographicOperations.ZeroMemory(sessionKey);
        sessionKey = null;
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        if (operation is not null) { e.Cancel = true; operation.Cancel(); }
        else
        {
            ClearInvocation();
            admission.Clear();
            outcome.Clear();
            signer?.Dispose();
        }
        base.OnClosing(e);
    }
}
