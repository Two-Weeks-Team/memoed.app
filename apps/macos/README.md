# Memoed for macOS

Memoed is a standalone app for macOS 26 or later. In **Capture**, choose an individual window and whether to include the microphone. Start or stop from the window, the menu bar, or with Shift–Command–R while Memoed has focus. The recording starts after the one-second arming interval. Cancel during arming to discard the unused session. Stopping after acquisition begins keeps the inputs already collected.

Memoed takes a snapshot when the recording begins and when you choose **Capture window**. To make screen text searchable, choose **Select a region** and drag on the captured preview. The drag belongs to Memoed’s preview. Records can be opened from Memories or the menu bar and pinned as a floating panel. Closing the panel leaves the record in Memories.

Write a note or capture a region, search the recent library by its text, and open the original. **Use in preparation** makes a local plan with that source revision. A correction keeps the original and marks an affected plan for review. Open the current memory and use **Add to preparation** to select its updated version. Voice and full-window originals are available in the chronological library. Search checks the newest 128 records and returns up to eight matches.

## Build and run on Apple Silicon

From the repository root, use the existing Swift packages and pinned Rust toolchain. The Xcode project and SwiftPM lock are checked in. The optional project generator is XcodeGen 2.44.1.

```sh
bash apps/macos/build.sh Debug
bash apps/macos/build.sh Release
```

Debug links Cargo’s dev archive, and Release links Cargo’s optimized release archive. The build script emits link maps in DerivedData. The production library uses the shared Swift Store’s Keychain provider. An applicable signing identity and permission acceptance are part of installation testing. The project links the Firebase SDK package, with initialization and remote routes left inactive in this local configuration.

```sh
bash apps/macos/test.sh
bash apps/macos/smoke.sh
bash apps/macos/test.sh --vision-probe
```

The lifecycle suite uses the native Rust library, a temporary encrypted Store, synthetic sensors and a deterministic screen-text recognizer. The Debug smoke opens the app window, menu bar and pin panel with synthetic data, then closes the app. The Vision probe separately reports language support and runs recognition on a fixed synthetic PNG. [Acceptance matrix](Acceptance.md) · [M2-04 execution report](../../docs/execution/v5.5/reports/M2-04.md)
