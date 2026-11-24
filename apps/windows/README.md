# Memoed for Windows

Open `Memoed.Windows.exe` on x64 Windows 11 build 26100 or later with the .NET 11 Desktop Runtime. The application uses the Rust Core DLL and Windows protected Store. The old `adapters/windows` consumer remains a conformance entry point.

```powershell
cargo build --locked --release -p memoed-native
$native = (Resolve-Path target/release/memoed_native.dll).Path
Push-Location apps/windows
dotnet publish Memoed.Windows.csproj -c Release -p:RestoreLockedMode=true -p:MemoedNativeDll="$native"
Pop-Location
```

Open `bin/Release/net11.0-windows10.0.26100.0/win-x64/publish/Memoed.Windows.exe` under `apps/windows`. The publish folder carries the Core DLL and the managed application. The library is local to the Windows user under `%LOCALAPPDATA%\Memoed\ProductStore-v1`.

Save a note, search for a word it contains, open its verified original, and prepare an editable draft. Save a correction and refresh the search to see it separately from the original. Select **Reference material** to distinguish a reading from a personal record. Search covers the latest 128 active local sources and reports when its scope or result count is bounded. The preparation editor holds a local draft for the current selection.

Choose an OS screen or window with **Capture screen**. Start and stop the microphone separately. Either saved original remains available if the other input fails. Ctrl+Alt+M, Ctrl+Alt+F9, and the tray provide explicit entry points. Close the window to keep the tray available. Use **Exit** in the tray to stop acquisition and leave the app.

## Paired Chrome handoff

Build the dedicated Windows companion from the common Chrome companion lock with Node 26.13.1. The generated `dist` folder is a candidate for an approved HTTPS origin. [Mailbox protocol](../../server/authority/mailbox.md)

```sh
npm --prefix apps/companion ci
node apps/windows/companion/build.mjs
```

Provisioning requires a trusted workspace gateway with the M1-03 confirmation backend, Firebase Authentication and App Check, and `/v0/authority` on the Chrome page's origin. Use the Windows and Chrome public keys and the session IDs for `begin_provisioning` with context `windows_runtime`. After verifying both key fingerprints and session choices, sign the returned intent in each pairing panel. Use the two signatures and the verified user confirmation for `confirm_provisioning`.

The Chrome enrollment panel takes the approved public Firebase configuration, the reCAPTCHA Enterprise site key, the full M1-03 subject, and `verificationKeys` from the pairing receipt. Connect the approved workspace account before queueing. The explicit Windows handoff panel takes an approved invocation in memory with the following fields.

| Fields | Source |
|---|---|
| `endpoint`, `companionUrl` | The same trusted HTTPS origin, with `/v0/authority` for the API and the dedicated companion page for Chrome |
| `ownerId`, `workspaceId`, `requesterSessionId` | The confirmed M1-03 workspace and Windows requester |
| `auth`, `appCheck` | Short-lived credentials supplied by the approved workspace access flow |
| `effect`, `claim` | The reviewed text Core effect and its M1-03 measurement or dispatch claim |

Open Chrome from the handoff panel. Enter the one-time key in the paired Chrome page before queueing the effect in Windows. Use Chrome's **Execute the approved request** action promptly because the admission capability lasts at most 30 seconds. Return to Windows to view the outcome. Cancel closes the mailbox and cancels local return. Documents or processes that lose a dispatch receipt preserve an unresolved outcome. The handoff transfers one prepared text effect and keeps the returned draft out of content Sync and Share.

For a CloudAI-disabled workspace, use the native local library, original view, correction, and editor. Windows-side automatic dispatch of a full question workflow and local Nano generation remain open in this candidate. [Acceptance results](../../docs/execution/v5.5/reports/M2-05.md)
