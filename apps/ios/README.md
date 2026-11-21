# Memoed for iOS

Memoed stores a new note or a selected text reference on this device. A search returns current excerpts from the protected store. Open the original before using a result in Preparation. A correction keeps the original and removes the previous revision from current search and preparation. Clear a search to return to the library and choose Show older memories to open earlier entries.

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

The Record menu starts a foreground audio memory or opens the system photo and video picker. Selected files must fit within 16 MiB. The app saves the selected original and shows its analysis status. Use View original to open the file from this device.

The optional microphone denial UI test uses an owned simulator where the product app is already installed. Revoke only this app's simulator microphone permission and set `TEST_RUNNER_MEMOED_MICROPHONE_DENIED=1` on the `xcodebuild test` command. Resetting the simulator permission separately exercises the system prompt. The simulator does not verify microphone hardware or recording quality.

To run the system photo picker UI test, add a synthetic image as the newest asset in an owned simulator using `xcrun simctl addmedia`. Set `TEST_RUNNER_MEMOED_SYNTHETIC_PICKER_PHOTO=1` on the `xcodebuild test` command and use English app UI.

The optional video UI test uses a synthetic movie in the owned simulator and `TEST_RUNNER_MEMOED_SYNTHETIC_PICKER_VIDEO=1`. The largest-text UI test uses `TEST_RUNNER_MEMOED_ACCESSIBILITY_TEXT=1` after setting the simulator to `accessibility-extra-extra-extra-large`. Restore the previous size when the test finishes.
