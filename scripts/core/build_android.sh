#!/usr/bin/env bash
set -euo pipefail
ndk="${MEMOED_NDK_HOME:?Set MEMOED_NDK_HOME to NDK 30.0.16248370}"
# Fail closed on a different production toolchain; do not modify the host SDK selection.
python3 - "$ndk/source.properties" <<'PY'
import sys
from pathlib import Path
props=dict(l.strip().split(' = ',1) for l in Path(sys.argv[1]).read_text().splitlines() if ' = ' in l)
assert props['Pkg.Revision']=='30.0.16248370',props['Pkg.Revision']
PY
case "$(uname -s)" in Darwin) host=darwin-x86_64;; Linux) host=linux-x86_64;; *) exit 1;; esac
compiler="$ndk/toolchains/llvm/prebuilt/$host/bin/aarch64-linux-android26-clang"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$compiler"
cargo build -p memoed-native --target aarch64-linux-android --locked
"$compiler" -std=c11 -Wall -Wextra -Werror -fPIC -shared adapters/android/memoed_jni.c target/aarch64-linux-android/debug/libmemoed_native.a -ldl -llog -lm -Wl,--version-script=adapters/android/exports.map -o target/aarch64-linux-android/debug/libmemoed_jni.so
"$ndk/toolchains/llvm/prebuilt/$host/bin/llvm-readelf" -h target/aarch64-linux-android/debug/libmemoed_jni.so
"$ndk/toolchains/llvm/prebuilt/$host/bin/llvm-nm" -D --defined-only target/aarch64-linux-android/debug/libmemoed_jni.so | rg 'Java_example_memoed_MemoedCore_process'
"$ndk/toolchains/llvm/prebuilt/$host/bin/llvm-nm" -D --defined-only target/aarch64-linux-android/debug/libmemoed_native.so | rg ' memoed_process_v1$'
echo 'Android arm64 API26 Rust library + JNI shared library built; device execution NOT_RUN'
