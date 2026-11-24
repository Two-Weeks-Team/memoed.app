using System.ComponentModel;
using System.Diagnostics;
using System.Media;
using System.Security.Cryptography;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Microsoft.Win32;
using Tray = System.Windows.Forms;

namespace Memoed.Windows;

public partial class MainWindow : Window
{
    private readonly ProductMemory memory;
    private readonly DispatcherTimer recordingLimit = new() { Interval = TimeSpan.FromSeconds(1) };
    private readonly CancellationTokenSource lifetime = new();
    private readonly Tray.NotifyIcon tray;
    private InputMonitor? input;
    private MicrophoneRecording? microphone;
    private readonly MicrophoneStartGate microphoneGate = new();
    private CancellationTokenSource? screenCapture;
    private bool microphoneBusy, savingNote, correcting, exiting, shortcutInitializing, handoffOpen, excludedFromCapture;
    private int activeShortcut;
    private long microphoneStartedAt;
    private SoundPlayer? playback;
    private MemoryStream? audioStream;
    private byte[]? audioBytes;

    internal MainWindow(ProductMemory memory)
    {
        this.memory = memory;
        InitializeComponent();
        var menu = new Tray.ContextMenuStrip();
        menu.Items.Add("Open Memoed", null, (_, _) => Dispatcher.Invoke(Reveal));
        menu.Items.Add("Capture screen", null, async (_, _) => await Dispatcher.InvokeAsync(async () => { Reveal(); await CaptureScreenAsync(); }).Task.Unwrap());
        menu.Items.Add("Start or stop microphone", null, async (_, _) => await Dispatcher.InvokeAsync(async () => { Reveal(); await ToggleMicrophoneAsync(); }).Task.Unwrap());
        menu.Items.Add("Exit", null, async (_, _) => await Dispatcher.InvokeAsync(ExitAsync).Task.Unwrap());
        tray = new Tray.NotifyIcon { Icon = System.Drawing.SystemIcons.Application, Text = "Memoed", ContextMenuStrip = menu, Visible = true };
        tray.DoubleClick += (_, _) => Dispatcher.Invoke(Reveal);
        recordingLimit.Tick += async (_, _) => await RefreshRecordingIndicatorAsync();
        // SystemEvents retains the subscribing synchronization context.
        // Stop the physical input even if WPF is busy with layout or a dialog.
        Task.Run(() => {
            SystemEvents.PowerModeChanged += PowerChanged;
            SystemEvents.SessionSwitch += SessionChanged;
        }).GetAwaiter().GetResult();
        Loaded += (_, _) => { RefreshLibrary(); LoadQuestionInput(); };
    }

    protected override void OnSourceInitialized(EventArgs e)
    {
        base.OnSourceInitialized(e);
        var hwnd = new WindowInteropHelper(this).Handle;
        if (HwndSource.FromHwnd(hwnd) is { } source)
            input = new InputMonitor(source, async () => { Reveal(); await CaptureScreenAsync(); });
        Shortcut.SelectedIndex = 0;
        excludedFromCapture = NativeWindowProtection.Exclude(hwnd);
    }

    private void ShortcutChanged(object sender, SelectionChangedEventArgs e)
    {
        if (shortcutInitializing || Shortcut.SelectedIndex < 0) return;
        if (Shortcut.SelectedIndex == 2)
        {
            input?.Clear();
            activeShortcut = 2;
            Report("Capture is available from this window and the tray.");
            return;
        }
        uint key = Shortcut.SelectedIndex == 0 ? 0x4dU : 0x78U;
        if (input?.Set(key) == true) { activeShortcut = Shortcut.SelectedIndex; return; }
        shortcutInitializing = true;
        Shortcut.SelectedIndex = activeShortcut == 0 && !IsLoaded ? 2 : activeShortcut;
        if (!IsLoaded) activeShortcut = 2;
        shortcutInitializing = false;
        Report("That shortcut is unavailable. Use the tray or select another shortcut.");
    }

    private void Reveal()
    {
        if (exiting) return;
        Show();
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Activate();
    }

    private async void CaptureScreen(object sender, RoutedEventArgs e) => await CaptureScreenAsync();

    private async Task CaptureScreenAsync()
    {
        if (screenCapture is not null || exiting || handoffOpen) return;
        if (!excludedFromCapture) { Report("Windows could not exclude Memoed from screen capture."); return; }
        using var selected = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
        screenCapture = selected;
        CapturedOriginal? frame = null;
        try
        {
            frame = await NativeCapture.PickFrameAsync(new WindowInteropHelper(this).Handle, selected.Token);
            if (frame is null) { Report("Screen capture canceled."); return; }
            selected.Token.ThrowIfCancellationRequested();
            await memory.SaveCaptureAsync(frame);
            RefreshLibrary();
            Report("Screen capture saved on this device.");
        }
        catch (Exception)
        {
            Report(microphone is null ? "Screen capture could not be saved." : "Screen capture is unavailable. The microphone can still be saved separately.");
        }
        finally
        {
            if (frame is not null) CryptographicOperations.ZeroMemory(frame.Bytes);
            screenCapture = null;
        }
    }

    private async void ToggleMicrophone(object sender, RoutedEventArgs e) => await ToggleMicrophoneAsync();

    private async Task ToggleMicrophoneAsync()
    {
        if (exiting) return;
        if (microphone is not null)
        {
            microphone.RequestStop();
            if (!microphoneBusy) await StopMicrophoneAsync();
            return;
        }
        if (microphoneBusy) return;
        var admission = microphoneGate.TryRegister();
        if (admission is null) { Report("Microphone recording is unavailable while this session is locked or suspended."); return; }
        microphoneBusy = true;
        var active = new MicrophoneRecording(admission);
        try
        {
            microphone = active;
            await active.StartAsync();
            microphoneStartedAt = Stopwatch.GetTimestamp();
            recordingLimit.Start();
            await RefreshRecordingIndicatorAsync();
            Report("Microphone recording. It stops after two minutes.");
        }
        catch (Exception)
        {
            active.Dispose();
            microphone = null;
            Report("Microphone unavailable. Previously saved notes and screen captures are available.");
        }
        finally { microphoneBusy = false; }
    }

    private async Task RefreshRecordingIndicatorAsync()
    {
        if (microphone is null) return;
        var elapsed = Stopwatch.GetElapsedTime(microphoneStartedAt);
        if (microphone.Finished || elapsed >= TimeSpan.FromMinutes(2)) { await StopMicrophoneAsync(); return; }
        MicrophoneButton.Content = $"Stop _microphone · {elapsed:mm\\:ss}";
        tray.Text = $"Memoed · Microphone {elapsed:mm\\:ss}";
    }

    private async Task StopMicrophoneAsync()
    {
        if (microphoneBusy || microphone is not { } active) return;
        microphoneBusy = true;
        microphone = null;
        recordingLimit.Stop();
        CapturedOriginal? recording = null;
        try
        {
            recording = await active.StopAsync();
            await memory.SaveCaptureAsync(recording);
            RefreshLibrary();
            Report("Microphone recording saved on this device.");
        }
        catch (Exception) { Report("Microphone recording could not be saved. Other saved items are available."); }
        finally
        {
            if (recording is not null) CryptographicOperations.ZeroMemory(recording.Bytes);
            active.Dispose();
            MicrophoneButton.Content = "Start _microphone";
            tray.Text = "Memoed";
            microphoneBusy = false;
        }
    }

    private void PowerChanged(object? sender, PowerModeChangedEventArgs e)
    {
        if (e.Mode == PowerModes.Suspend) RequestSessionStop();
        else if (e.Mode == PowerModes.Resume) microphoneGate.SetSuspended(false);
    }

    private void SessionChanged(object sender, SessionSwitchEventArgs e)
    {
        if (e.Reason is SessionSwitchReason.SessionLock or SessionSwitchReason.SessionLogoff)
        {
            if (e.Reason == SessionSwitchReason.SessionLogoff) microphoneGate.Close();
            else microphoneGate.SetLocked(true);
            Dispatcher.BeginInvoke(StopForSessionEnd);
        }
        else if (e.Reason == SessionSwitchReason.SessionUnlock) microphoneGate.SetLocked(false);
    }

    private void RequestSessionStop()
    {
        microphoneGate.SetSuspended(true);
        Dispatcher.BeginInvoke(StopForSessionEnd);
    }

    private async void StopForSessionEnd()
    {
        screenCapture?.Cancel();
        if (!microphoneBusy && microphone?.StopRequested == true) await StopMicrophoneAsync();
        ClearOriginal();
    }

    private async void SaveNote(object sender, RoutedEventArgs e)
    {
        if (savingNote) return;
        savingNote = true;
        string draft = Note.Text;
        try
        {
            await memory.SaveNoteAsync(draft, ReferenceNote.IsChecked == true);
            if (Note.Text == draft) Note.Clear();
            RefreshLibrary();
            Report("Note saved on this device.");
        }
        catch (Exception) { Report("Note could not be saved. Your draft is still open."); }
        finally { savingNote = false; }
    }

    private void Search(object sender, RoutedEventArgs e) => RefreshLibrary();
    private void SearchKey(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        RefreshLibrary();
        e.Handled = true;
    }

    private void RefreshLibrary()
    {
        try
        {
            var (entries, truncated) = memory.Find(Query.Text);
            Library.ItemsSource = entries;
            Report(entries.Count == 0 ? "No matching saved memories." : truncated ? $"Showing {entries.Count} of the most recent matches." : $"{entries.Count} saved memories.");
        }
        catch (Exception)
        {
            Library.ItemsSource = null;
            Report("The protected library could not be read.");
        }
    }

    private void SelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        ClearOriginal();
        Draft.Clear();
        Draft.Visibility = Visibility.Collapsed;
        Correction.Clear();
        OriginalButton.IsEnabled = Library.SelectedItem is MemoryEntry;
        bool text = Library.SelectedItem is MemoryEntry { Kind: "note" or "web" };
        PrepareButton.IsEnabled = CorrectButton.IsEnabled = text;
        Correction.Visibility = text ? Visibility.Visible : Visibility.Collapsed;
    }

    private void OpenOriginal(object sender, RoutedEventArgs e)
    {
        if (Library.SelectedItem is not MemoryEntry entry) return;
        ClearOriginal();
        try
        {
            if (entry.Kind is "note" or "web")
            {
                OriginalText.Text = memory.OriginalText(entry);
                OriginalText.Visibility = Visibility.Visible;
            }
            else if (entry.Kind == "photo")
            {
                byte[] bytes = memory.Original(entry);
                try
                {
                    using var stream = new MemoryStream(bytes);
                    OriginalImage.Source = BitmapFrame.Create(stream, BitmapCreateOptions.PreservePixelFormat, BitmapCacheOption.OnLoad);
                    OriginalImage.Visibility = Visibility.Visible;
                }
                finally { CryptographicOperations.ZeroMemory(bytes); }
            }
            else if (entry.Kind == "audio")
            {
                audioBytes = memory.Original(entry);
                audioStream = new MemoryStream(audioBytes);
                playback = new SoundPlayer(audioStream);
                playback.Load();
                playback.Play();
                Report("Playing the saved microphone original.");
            }
        }
        catch (Exception) { ClearOriginal(); Report("Original unavailable. Refresh the library to check its current version."); }
    }

    private void ClearOriginal()
    {
        playback?.Stop();
        playback?.Dispose();
        playback = null;
        audioStream?.Dispose();
        audioStream = null;
        if (audioBytes is not null) CryptographicOperations.ZeroMemory(audioBytes);
        audioBytes = null;
        OriginalImage.Source = null;
        OriginalImage.Visibility = Visibility.Collapsed;
        OriginalText.Clear();
        OriginalText.Visibility = Visibility.Collapsed;
    }

    private async void Correct(object sender, RoutedEventArgs e)
    {
        if (correcting || Library.SelectedItem is not MemoryEntry entry) return;
        correcting = true;
        correctingSourceId = entry.Id;
        Task<QuestionRevocation>? withdrawal = null;
        try
        {
            try
            {
                await memory.CorrectAsync(entry, Correction.Text, () => {
                    withdrawal = WithdrawQuestionForCorrection(entry.Id);
                });
                RefreshLibrary();
                Report("Correction saved. The original is available separately.");
            }
            catch (Exception) { Report("Correction could not be saved. Refresh and select a current memory."); }
            if (withdrawal is not null) await ShowCorrectionWithdrawal(withdrawal);
        }
        finally { correcting = false; correctingSourceId = null; }
    }

    private void Prepare(object sender, RoutedEventArgs e)
    {
        if (Library.SelectedItem is not MemoryEntry entry) return;
        try
        {
            Draft.Text = memory.Prepare(entry);
            Draft.Visibility = Visibility.Visible;
            Draft.Focus();
            Report("Draft opened with the current evidence from this device.");
        }
        catch (Exception) { Report("Open a current text original to prepare a draft."); }
    }

    private void OpenHandoff(object sender, RoutedEventArgs e)
    {
        if (handoffOpen || screenCapture is not null) return;
        handoffOpen = true;
        try { new HandoffWindow { Owner = this }.ShowDialog(); }
        finally { handoffOpen = false; }
    }
    private void Report(string message) => Status.Text = message;

    protected override void OnClosing(CancelEventArgs e)
    {
        if (!exiting)
        {
            e.Cancel = true;
            ClearOriginal();
            _ = CancelActiveQuestion();
            Hide();
        }
        base.OnClosing(e);
    }

    private async Task ExitAsync()
    {
        if (exiting) return;
        exiting = true;
        microphoneGate.Close();
        lifetime.Cancel();
        microphone?.RequestStop();
        await CancelActiveQuestion();
        try { if (questionTask is { } question) await question; } catch (Exception) { }
        while (screenCapture is not null || microphoneBusy || savingNote || correcting) await Task.Delay(50);
        questionConnection?.Dispose();
        await StopMicrophoneAsync();
        ClearOriginal();
        recordingLimit.Stop();
        SystemEvents.PowerModeChanged -= PowerChanged;
        SystemEvents.SessionSwitch -= SessionChanged;
        input?.Dispose();
        tray.ContextMenuStrip?.Dispose();
        tray.Dispose();
        lifetime.Dispose();
        memory.Dispose();
        Application.Current.Shutdown();
    }
}
