# Build Memoed from source

Use the release's exact source commit and tracked dependency locks. Build on a clean checkout and keep local Firebase options, signing material and devices outside Git.

| Component | Build requirements | Output and next step |
| --- | --- | --- |
| [iOS](../../apps/ios/README.md) | Xcode 27 with Swift 6.4 and the iOS 27 SDK. Rust 1.100.0 with `aarch64-apple-ios-sim` for an Apple silicon simulator or `aarch64-apple-ios` for a device. | Build the Rust archive for the same destination. `Memoed.app` targets iOS 26 or later. Apple Foundation Models requires iOS 27 and a supported, ready system model. The physical test used development-signed Debug. Release has no cloud route. |
| [Android](../../apps/android/README.md) | JDK 17, SDK 37, Build Tools 36.0.0, NDK 30.0.16248370, Gradle 9.9.1 wrapper and Rust 1.100.0 with `aarch64-linux-android` | Build the ARM64 JNI library first. Gradle writes APKs under `apps/android/app/build/outputs/apk/`. The CI Release output is unsigned. Keep local Firebase configuration out of any distribution package. |
| [Chrome](../../apps/chrome/README.md) | Rust 1.100.0, wasm-bindgen CLI 0.2.130, Node 26.13.1, npm 11.20.0 | Build Core WASM and bundle the extension under `apps/chrome/dist`. Load it unpacked in Google Chrome. |
| [Companion](deployment.md#companion) | Chrome build requirements and an authorized HTTPS origin for browser integration | Build output in `apps/companion/dist`. The optional cloud page requires separate build-time options. |
| [Authority](deployment.md#authority) | Docker Buildx and Compose, Linux/amd64 image target | Build the container and run the synthetic transport smoke before configuring staging. |
| [Landing and sample workspace](../../apps/web/README.md) | Node 26.13.1 and the tracked npm lock | `apps/web/dist` serves the landing and browser-local sample workspace. |

## Core checks

From the repository root:

```sh
cargo fmt --all --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
```

The component guides contain the platform tests and model or OS prerequisites. For install and first use, see [Get started](../user/getting-started.md). For deployed components, see [Package and deploy](deployment.md).

## Android configured Debug

Build the ARM64 JNI library and install the pinned Android toolchain in the [Android build guide](../../apps/android/README.md#build). In your own or an authorized Firebase project, select the registered Debug app `co.twoweeks.memoedagent.debug`. From the repository root, copy its configuration from a private location and assemble Debug:

```sh
install -m 600 "$MEMOED_ANDROID_FIREBASE_OPTIONS" apps/android/app/google-services.json
bash apps/android/gradlew -p apps/android --no-daemon --dependency-verification strict :app:assembleDebug
adb -s "$MEMOED_TEST_DEVICE" install apps/android/app/build/outputs/apk/debug/app-debug.apk
```

Set `MEMOED_ANDROID_FIREBASE_OPTIONS` to your own matching JSON file and `MEMOED_TEST_DEVICE` to the supported test device. Keep the copied file out of Git. The build reads it only for Debug. The public Release APK omits these options and stays a local preview. On a supported phone use the [Android question and original walkthrough](../user/getting-started.md#android). The [status-only probe](../../apps/android/README.md#instrumentation) can check readiness and the selected model on a configured build. The runtime’s STABLE category selects the model for the device.

Cloud needs the [Android App Check, sign-in and enrollment steps](../../apps/android/README.md#server-authority-sign-in-and-sync-m4-01-debug-entry-points), then the [user consent and original check](../user/getting-started.md#cloud-questions). The Debug enrollment guide points to the team authority for its production mode. Use the authorized operator path for that service. The loopback mode tests synthetic transport without production enrollment. A separate staging endpoint requires matching client registration, server policies and credentials. A Firebase JSON alone leaves those authority requirements in place.

## iOS source and signing

Use the [pinned device or Simulator build instructions](../../apps/ios/README.md#build-for-an-ios-simulator). For an owned iPhone, build the Rust archive for `aarch64-apple-ios` and use the iPhoneOS SDK:

```sh
rustup target add --toolchain 1.100.0 aarch64-apple-ios
SDKROOT="$(xcrun --sdk iphoneos --show-sdk-path)" \
  CARGO_TARGET_DIR="$PWD/target/m2-01/rust" rustup run 1.100.0 cargo build --locked \
  -p memoed-native --target aarch64-apple-ios
open apps/ios/Memoed.xcodeproj
```

In Xcode select the **Memoed** scheme, your iPhone and your own compatible development signing team and provisioning profile, then choose **Run**. The local library builds for iOS 26 or later. Local AI requires a supported iPhone on iOS 27 or later with the ready Apple Intelligence system model. Follow the [local question and original walkthrough](../user/getting-started.md#ios). Use Simulator for the library and interface checks.

For Cloud, use **Debug** and place your approved bundle-matching plist at `apps/ios/LocalFirebase/GoogleService-Info.plist` before building. Register the debug token for that Firebase app and pass it as `FIRAAppCheckDebugToken` in a private launch environment. The operator must separately issue the authorized debug-stage enrollment for the device and authority. The team’s prior temporary enrollment has ended. Review the [Debug route contract](../../apps/ios/README.md#cloud-question-route-debug-only) before enabling Cloud AI and original-text consent. Release omits the plist and Cloud route.

## Chrome ZIP

Use the pinned Chrome toolchain and Python 3.9 or later. From the repository root, build the browser WASM with the same path remapping as the source workflow, install the locked npm dependencies and package a fresh extension build:

```sh
rustup target add --toolchain 1.100.0 wasm32-unknown-unknown
RUSTFLAGS="--remap-path-prefix=$PWD=/memoed --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo" \
  cargo +1.100.0 build --locked -p memoed-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir target/web-pkg target/wasm32-unknown-unknown/release/memoed_wasm.wasm
npm --prefix apps/chrome ci
env -u MEMOED_COMPANION_URL -u MEMOED_COMPANION_CLOUD_URL MEMOED_WASM_DIR="$PWD/target/web-pkg" \
  python3 scripts/package_chrome.py target/release-package/memoed-chrome.zip
shasum -a 256 target/release-package/memoed-chrome.zip
```

Use a fresh output path for each build. The packager builds in a temporary directory and writes the ZIP once all entries are ready. To install, extract the ZIP and select the directory containing `manifest.json` in Chrome's **Load unpacked** dialog. To build for a trusted, existing [Companion](../../apps/chrome/README.md#build), set its full HTTPS URLs during packaging.

For the verified on-device package, use the same toolchain and set only the existing local Companion URL. Keep the output paths separate:

```sh
env -u MEMOED_COMPANION_CLOUD_URL MEMOED_COMPANION_URL="https://memoed-app-20261125.web.app/" \
  MEMOED_WASM_DIR="$PWD/target/web-pkg" \
  python3 scripts/package_chrome.py target/release-package/memoed-chrome-on-device.zip
```

The [v0.1.0 assets](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) include both Chrome ZIPs, a signed ARM64 Android APK, a source and environment manifest, and SHA-256 checksums. Use your own signing identity for Android builds you distribute and your own development provisioning profile for iOS device builds. The [verification records](../evidence/README.md#match-the-build-you-install) distinguish the earlier configured device builds from the release packages.

## Chrome cloud build

For a self-configured build, use the [Chrome extension build](../../apps/chrome/README.md#build) and the [Companion deployment guide](deployment.md#companion). Provide your registered Web app options in the local JSON named by `MEMOED_LOCAL_FIREBASE_CONFIG`. For Cloud, the local JSON named by `MEMOED_CLOUD_OPTIONS` contains `authorityOrigin`, `appCheckSiteKey` and the enabled question policy IDs and SHA-256 values. Supply the trusted HTTPS origin you operate and keep the registered App Check provider, authority and Firebase project aligned.

With the Core WASM built and locked npm dependencies installed, the extension and Companion take these inputs:

```sh
MEMOED_COMPANION_URL="$MEMOED_LOCAL_COMPANION_URL" \
  MEMOED_COMPANION_CLOUD_URL="$MEMOED_CLOUD_COMPANION_URL" \
  MEMOED_WASM_DIR="$PWD/target/web-pkg" npm --prefix apps/chrome run build
MEMOED_CHROME_EXTENSION_ID="$MEMOED_EXTENSION_ID" \
  MEMOED_LOCAL_FIREBASE_CONFIG="$MEMOED_FIREBASE_OPTIONS_FILE" \
  MEMOED_CLOUD_OPTIONS="$MEMOED_CLOUD_OPTIONS_FILE" \
  MEMOED_WASM_DIR="$PWD/target/web-pkg" npm --prefix apps/companion run build
```

Set the two Companion URLs to your local-model and cloud entry pages on HTTPS and use the extension ID shown in Chrome. Deploy to an authorized origin with the tracked Hosting headers and confirm that it retains the opener. Choose the [consented Cloud walkthrough](../user/getting-started.md#cloud-questions) only after App Check and authority enrollment are ready. This source option uses your configuration. The downloadable on-device ZIP points to the team’s existing local Companion and omits Cloud.

The separate [Chrome Cloud preview](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.1-cloud-preview) was packaged from source `6eaf92247b9db67fcdf2834ae880605a6460a8a8` with Node 26.13.1, npm 11.20.0 and the existing Core WASM. Its release manifest records the exact ZIP, lockfile and WASM hashes, public HTTPS destinations, and Hosting identity. Use the [Cloud preview installation and access conditions](../user/getting-started.md#chrome-cloud-preview) before opening a question.
