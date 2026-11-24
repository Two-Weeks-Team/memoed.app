# Memoed for macOS

Memoed is a standalone app for macOS 26 or later. In **Capture**, choose an individual window and whether to include the microphone. Start or stop from the window, the menu bar, or with Shift–Command–R while Memoed has focus. The recording starts after the one-second arming interval. Cancel during arming to discard the unused session. Stopping after acquisition begins keeps the inputs already collected.

Memoed takes a snapshot when the recording begins and when you choose **Capture window**. To make screen text searchable, choose **Select a region** and drag on the captured preview. The drag belongs to Memoed’s preview. Records can be opened from Memories or the menu bar and pinned as a floating panel. Closing the panel leaves the record in Memories.

Write a note or capture a region, search the recent library by its text, and open the original. **Use in preparation** makes a local plan with that source revision. A correction keeps the original and marks an affected plan for review. Open the current memory and use **Add to preparation** to select its updated version. Voice and full-window originals are available in the chronological library. Search checks the newest 128 records and returns up to eight matches.

## Build and run on Apple Silicon

From the repository root, use the existing Swift packages and pinned Rust toolchain. The Xcode project and SwiftPM lock are checked in. The optional project generator is XcodeGen 2.44.1.

```sh
export CARGO_TARGET_DIR="$PWD/target/m2-04/rust"
export RUSTC="$(rustup which --toolchain 1.100.0 rustc)"
rustup run 1.100.0 cargo build --locked -p memoed-native
xcodebuild -project apps/macos/Memoed.xcodeproj -scheme Memoed \
  -configuration Debug -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath target/m2-04/DerivedData -onlyUsePackageVersionsFromResolvedFile \
  -skipPackageUpdates ARCHS=arm64 CODE_SIGNING_ALLOWED=NO build
```

The production library uses the shared Swift Store’s Keychain provider. An applicable signing identity and permission acceptance are part of installation testing. The SDK package is linked by the project, with Firebase initialization and remote routes left inactive in this local configuration.

```sh
bash apps/macos/test.sh
bash apps/macos/smoke.sh
```

The first command runs the product lifecycle against the native Rust library and a temporary encrypted Store using synthetic sensor inputs. The second launches the Debug app bundle, checks the window, menu bar and pin panel with synthetic data, then closes it. [Acceptance matrix](Acceptance.md) · [M2-04 execution report](../../docs/execution/v5.5/reports/M2-04.md)
