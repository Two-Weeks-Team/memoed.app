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
