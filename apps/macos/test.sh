#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

out="$PWD/target/m2-04"
mkdir -p "$out/tests"
export CARGO_TARGET_DIR="$out/rust"
export RUSTC="$(rustup which --toolchain 1.100.0 rustc)"
rustup run 1.100.0 cargo build --locked -p memoed-native

sqlite=adapters/swift/store/Sources/CSQLite
swiftc -swift-version 6 -target arm64-apple-macos26.0 -I "$sqlite" -parse-as-library -emit-library -static \
  -emit-module -module-name MemoedStore adapters/swift/store/Sources/MemoedStore/*.swift \
  -o "$out/tests/libMemoedStore.a" -emit-module-path "$out/tests/MemoedStore.swiftmodule"

swiftc -swift-version 6 -target arm64-apple-macos26.0 -I "$sqlite" -I "$out/tests" -I adapters/swift \
  adapters/swift/{MemoedNative,MemoedRuntime,StoreRuntime}.swift \
  apps/macos/Memoed/{CaptureCoordinator,CaptureSession,InputMonitor,LocalLibrary,MacModel,Microphone,ScreenCapture,ScreenTextRecognition,TrayController}.swift \
  apps/macos/Tests/Journey.swift \
  "$out/tests/libMemoedStore.a" "$out/rust/debug/libmemoed_native.a" -lsqlite3 -o "$out/tests/journey"
"$out/tests/journey" "$@"
