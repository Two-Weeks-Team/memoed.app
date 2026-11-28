# Memoed for iOS

Memoed opens on Capture. Record audio, take a photo or write a note, then find it again through search or the latest-record shortcut. The secondary actions record video, import from Photos and save reading. The search filter selects all records, your records or saved reading. Memories displays the device library in reverse chronological order and loads earlier entries as you scroll. Tap a memory to open its original.

Preparation collects selected originals and groups them into named plans. Each selection refers to a specific source revision. Correcting a memory preserves its original and marks the earlier selection for review in any affected plan. Existing notes, originals and preparation selections use the same protected store after an app update.

## Build for an iOS simulator

Build with [Xcode 27](https://developer.apple.com/documentation/xcode-release-notes/xcode-27-release-notes), including Swift 6.4 and the iOS 27 SDK, on Apple silicon. The project targets iOS 26 or later and resolves the pinned SwiftPM graph for the local Swift Store and SDK packages. Build the Rust archive for the destination first.

```sh
rustup target add --toolchain 1.100.0 aarch64-apple-ios-sim
SDKROOT="$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  CARGO_TARGET_DIR="$PWD/target/m2-01/rust" rustup run 1.100.0 cargo build --locked \
  -p memoed-native --target aarch64-apple-ios-sim
xcodebuild -project apps/ios/Memoed.xcodeproj -scheme Memoed \
  -destination 'generic/platform=iOS Simulator' -configuration Debug \
  -derivedDataPath target/m2-01/DerivedData -onlyUsePackageVersionsFromResolvedFile \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- ARCHS=arm64 build
```

For a physical-device build, install `aarch64-apple-ios` with `rustup target add --toolchain 1.100.0 aarch64-apple-ios`. Use that target, set `SDKROOT` with `xcrun --sdk iphoneos --show-sdk-path`, and select an iOS device destination in Xcode. Use an applicable signing profile for installation. The app includes a Swift Firebase package dependency. This local path opens the device-local library without an initialized Firebase app. Apple Foundation Models requires iOS 27 or later with a supported, ready system model.

[Acceptance matrix](Acceptance.md) · [Product walkthrough](../../docs/demo/README.md)

## Optional local Firebase configuration (Debug only)

Place an approved `GoogleService-Info.plist` at `apps/ios/LocalFirebase/GoogleService-Info.plist`. Only this file is gitignored; never commit it. The tracked directory exists in clean checkouts. Debug builds optionally copy the file into the app bundle root, where the bootstrap loads it. Release builds never include or configure it, even when the local file exists.

The copy phase declares only `LocalFirebase` as its input directory and the bundled plist as its output, leaving the app's inherited script-sandboxing settings unchanged. It reads only the approved plist and runs every build, removing any stale bundled copy before optionally copying the Debug file. No plist is required for a clean Debug or Release build.

Debug startup configures Firebase once only when the app and plist bundle identifiers both equal `co.2weeks.memoedagent`, the required app ID/API key/project ID/sender ID are non-empty strings, and the plist has valid types and an iOS app ID format. Firebase data collection defaults to disabled. Missing or rejected configuration leaves Firebase unconfigured and preserves the local library and current question fallback: no question cloud route or cloud calls are enabled. Billing must remain disconnected.

## Cloud question route (Debug only)

With Firebase configured, Debug builds install the App Check debug provider before `FirebaseApp.configure`; the token comes from the `FIRAAppCheckDebugToken` launch environment (a personal scheme or `devicectl` launch, never the shared scheme). A question takes the cloud route only when all of these hold: the user turned on **Settings > Memoed > Cloud AI questions** (off by default), **On-device only** is off, the device has a registration file from debug-stage enrollment. Existing Cloud AI consent does not grant access to originals: **Use matching original text with Cloud AI** is a separate, default-off setting. Without it a grounded cloud route sends no credentials or SDK request; the local route can still read verified on-device text. Cloud grants bind the exact Source revisions selected by local search, and source changes withhold stale answers.

The route follows [the iOS question authority contract](../../docs/execution/v5.5/ios-question-authority-contract.md): a Secure Enclave P-256 device key, Firebase ID token (anonymous) and App Check headers, a server grant, permits and claims before each model request, and a signed receipt after it. AI Logic uses limited-use App Check tokens. Withdrawing Cloud AI consent revokes the server scope before the next model request. While a cloud question runs, the question screen also shows **Withdraw cloud consent** (decision D-18): it turns the Settings value off, sends the server `revoke` at once, cancels the question to stop the SDK call, and ends the run as withdrawn without showing a later answer. The route key is in the Secure Enclave; only simulator builds have a software key. Release builds have no cloud route.

The App Check exchange and anonymous sign-in that fill `memoed-route-status.json` are an operator gate for the iPhone run (G1), not a product path. They run only when the launch environment sets `MEMOED_ROUTE_PROBE=1`; any other launch makes no Firebase request, and App Check token auto-refresh is off. A launch with `MEMOED_IOS_RETURN_CLEANUP=1` deletes the question keys and the Firebase anonymous user from the Keychain and removes the registration file (rental return).

Debug builds also keep a per-question ledger (hashes and metadata only) under `Application Support/MemoedRouteEvidence/` for the question route described in the [product verification records](../../docs/evidence/README.md). Google sign-in is deferred (Sync is Android scope).

When hosted by XCTest, startup skips Firebase configuration even if a local plist is bundled. Unit tests use explicit temporary file paths and injected inputs, never a developer's Firebase app state or config.

## Local media

Audio recording uses the foreground microphone. Taking a photo or recording video opens the system camera on supported hardware. If the camera is unavailable, the user can choose an existing item in Photos. The per-original limit is 16 MiB. Imported files retain their original bytes and their import provenance. Media that has no analysis yet can still be opened from the library.

New supported photos and recordings are saved first, then enrolled for automatic analysis. Before the first transfer, a separate automatic-media choice explains the current item and future new originals. Once allowed, later saves do not require an Analyse tap. Turning it off declines unstarted work; enabling it later does not upload OFF-period originals. Observed refusal during an asynchronous save also excludes that original. Automatic analysis does not enable Cloud AI questions, matching-original text, Sync or Share.

Supported inputs are complete JPEG/PNG images up to 10 MiB and 4096 pixels per edge, or complete 16 kHz mono PCM WAV recordings up to 120 seconds. The existing Capture path transcribes bounded recording chunks or extracts visible image text, then attaches checked text and indexes it without altering the original. Unsupported formats stay unanalysed. On-device-only mode does not send media to cloud analysis. The original view retains **Analyse original** as explicit per-original recovery where the existing run policy permits it; a previous failed or interrupted run is never silently resubmitted by automatic scheduling.

The original view keeps extracted text and your correction separate. Search and question citations reopen the current verified original. Recording seek positions come only from checked PCM chunk ranges; corrections do not acquire word timestamps. An unfinished provider dispatch is not submitted as a new request. Only a settled failed or cancelled run with no unknown consumption or pending cleanup can be explicitly retried.

The optional microphone denial UI test uses an owned simulator where the product app is already installed. Revoke only this app's simulator microphone permission and set `TEST_RUNNER_MEMOED_MICROPHONE_DENIED=1` on the `xcodebuild test` command. Resetting the simulator permission separately exercises the system prompt. The simulator does not verify microphone hardware or recording quality.

To run the system photo picker UI test, add a synthetic image as the newest asset in an owned simulator using `xcrun simctl addmedia`. Set `TEST_RUNNER_MEMOED_SYNTHETIC_PICKER_PHOTO=1` on the `xcodebuild test` command and use English app UI.

The optional video UI test uses a synthetic movie in the owned simulator and `TEST_RUNNER_MEMOED_SYNTHETIC_PICKER_VIDEO=1`. The largest-text UI test uses `TEST_RUNNER_MEMOED_ACCESSIBILITY_TEXT=1` after setting the simulator to `accessibility-extra-extra-extra-large`. Restore the previous size when the test finishes.
