# Memoed for iOS

Memoed opens on Capture. Record audio, take a photo or write a note, then find it again through search or the latest-record shortcut. The secondary actions record video, import from Photos and save reading. The search filter selects all records, your records or saved reading. Memories displays the device library in reverse chronological order and loads earlier entries as you scroll. Tap a memory to open its original.

Preparation collects selected originals and groups them into named plans. Each selection refers to a specific source revision. Correcting a memory preserves its original and marks the earlier selection for review in any affected plan. Existing notes, originals and preparation selections use the same protected store after an app update.

## Build for an iOS simulator

The Memoed Xcode project targets iOS 26 or later. The project consumes the local Swift Store and Firebase SDK packages and resolves their pinned SwiftPM graph. Build the Rust archive for the destination first.

```sh
CARGO_TARGET_DIR="$PWD/target/m2-01/rust" rustup run 1.100.0 cargo build --locked \
  -p memoed-native --target aarch64-apple-ios-sim
xcodebuild -project apps/ios/Memoed.xcodeproj -scheme Memoed \
  -destination 'generic/platform=iOS Simulator' -configuration Debug \
  -derivedDataPath target/m2-01/DerivedData -onlyUsePackageVersionsFromResolvedFile \
  CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- ARCHS=arm64 build
```

For a physical-device build, use the same Rust command with `aarch64-apple-ios` and an iOS device destination. Use an applicable signing profile for installation. The app includes a Swift Firebase package dependency. This local path opens the device-local library without an initialized Firebase app.

[Acceptance matrix](Acceptance.md) · [Product plan](../../docs/product/plan.md)

## Local media

Audio recording uses the foreground microphone. Taking a photo or recording video opens the system camera on supported hardware. If the camera is unavailable, the user can choose an existing item in Photos. The per-original limit is 16 MiB. Imported files retain their original bytes and their import provenance. Media that has no analysis yet can still be opened from the library.

The optional microphone denial UI test uses an owned simulator where the product app is already installed. Revoke only this app's simulator microphone permission and set `TEST_RUNNER_MEMOED_MICROPHONE_DENIED=1` on the `xcodebuild test` command. Resetting the simulator permission separately exercises the system prompt. The simulator does not verify microphone hardware or recording quality.

To run the system photo picker UI test, add a synthetic image as the newest asset in an owned simulator using `xcrun simctl addmedia`. Set `TEST_RUNNER_MEMOED_SYNTHETIC_PICKER_PHOTO=1` on the `xcodebuild test` command and use English app UI.

The optional video UI test uses a synthetic movie in the owned simulator and `TEST_RUNNER_MEMOED_SYNTHETIC_PICKER_VIDEO=1`. The largest-text UI test uses `TEST_RUNNER_MEMOED_ACCESSIBILITY_TEXT=1` after setting the simulator to `accessibility-extra-extra-extra-large`. Restore the previous size when the test finishes.
