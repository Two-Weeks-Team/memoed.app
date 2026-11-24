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

## Ask a question with paired Chrome

Build the dedicated Windows companion from the common Chrome companion lock with Node 26.13.1. The generated `dist` folder is a candidate for an approved HTTPS origin. [Mailbox protocol](../../server/authority/mailbox.md)

```sh
npm --prefix apps/companion ci
node apps/windows/companion/build.mjs
```

Provisioning requires a trusted workspace gateway with the M1-03 confirmation backend, Firebase Authentication and App Check, and `/v0/authority` on the Chrome page's origin. Use the Windows and Chrome public keys and the session IDs for `begin_provisioning` with context `windows_runtime`. After verifying both key fingerprints and session choices, sign the returned intent in each pairing panel. Use the two signatures and the verified user confirmation for `confirm_provisioning`.

The Chrome enrollment panel takes the approved public Firebase configuration, the reCAPTCHA Enterprise site key, the full M1-03 subject, and `verificationKeys` from the pairing receipt. Connect the approved workspace account in Chrome.

The approved workspace provisioner installs `RegistrationJson` under `HKLM\SOFTWARE\Memoed\QuestionWorkspace`. It pins the full `authority` and `chrome` URLs, `ownerId`, `workspaceId`, `requesterId`, `requesterSessionId`, approved `modelProfile`, `dispatchEvidenceId`, and the `plan` and `explain` policy objects containing `id` and `digest`. The workspace sign-in provisioner supplies the short-lived credentials as a Windows Generic Credential. The credential target is `Memoed/WindowsQuestion/` followed by the SHA-256 of the UTF-8 JSON array `[authority, chrome, workspaceId, ownerId, requesterId, requesterSessionId]`. Its UTF-8 credential blob contains those six binding fields plus `auth`, `appCheck` and `expiresAtMs`. Each launch and credential read checks the installed registration again. Tokens stay out of the application UI, process arguments and URLs.

Open **Connect registered Chrome** and check the displayed workspace and URLs. Enter the displayed one-time key in the paired Chrome page. In Windows, type a question and choose whether to include the verified text original selected from search. Read the exact scope before confirming. Chrome displays **Execute the approved request** for a ready stage. It holds the key for the stages of that question while the page and deadline remain current. Windows shows the verified answer or its failure state. **Open cited original** revalidates scope and opens the exact source range. **Restore last question** reads the protected run and accepts no new inference dispatch.

The Windows client uses the existing `/v0/authority` controls and mailbox. The same-origin `/v0/windows-question-verification` route authorizes the Windows question policies and a currently selected local original. An approved local selection can be used for a question with Sync disabled. The server requires trusted workspace policy, local-source provenance and provider observation ports. Production integration and App Check are pending M4-01. For a CloudAI-disabled workspace, the library, original view, correction and preparation editor remain available. [Question acceptance](QuestionAcceptance.md) · [Verifier contract](../../server/authority/windows-question.md)
