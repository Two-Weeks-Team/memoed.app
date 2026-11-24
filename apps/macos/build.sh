#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

configuration="${1:-Debug}"
case "$configuration" in
  Debug) cargo_profile=dev ;;
  Release) cargo_profile=release ;;
  *) printf 'Usage: %s [Debug|Release]\n' "$0" >&2; exit 2 ;;
esac

export CARGO_TARGET_DIR="$PWD/target/m2-04/rust"
export RUSTC="$(rustup which --toolchain 1.100.0 rustc)"
rustup run 1.100.0 cargo build --locked -p memoed-native --profile "$cargo_profile"
xcodebuild -project apps/macos/Memoed.xcodeproj -scheme Memoed \
  -configuration "$configuration" -destination 'platform=macOS,arch=arm64' \
  -derivedDataPath target/m2-04/DerivedData -onlyUsePackageVersionsFromResolvedFile \
  -skipPackageUpdates ARCHS=arm64 CODE_SIGNING_ALLOWED=NO ENABLE_DEBUG_DYLIB=NO LD_GENERATE_MAP_FILE=YES build
