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
    private readonly TextBox publicKey = new() { IsReadOnly = true };
    private readonly TextBlock status = new() { TextWrapping = TextWrapping.Wrap };
    private ECDsaCng? signer;

    internal HandoffWindow()
    {
        Title = "Register Windows requester";
        Width = 560;
        MinWidth = 480;
        Height = 340;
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
        Add(status);
        Content = new ScrollViewer { Content = panel, VerticalScrollBarVisibility = ScrollBarVisibility.Auto };
        SourceInitialized += (_, _) => NativeWindowProtection.Exclude(new WindowInteropHelper(this).Handle);
        Loaded += (_, _) => OpenKey();
    }

    private void OpenKey()
    {
        try
        {
            signer = WindowsQuestionConnection.OpenKey();
            publicKey.Text = RelayCipher.Encode(signer.ExportSubjectPublicKeyInfo());
            status.Text = "Use the workspace registration service to confirm this device key.";
        }
        catch (CryptographicException) { status.Text = "The Windows requester key is unavailable."; }
    }

    protected override void OnClosing(CancelEventArgs e)
    {
        signer?.Dispose();
        base.OnClosing(e);
    }
}
