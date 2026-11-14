#!/usr/bin/env bash
set -euo pipefail
# Publish optimized bytes with remapped compiler paths; native release unwinding
# remains governed by Cargo.toml. This per-command setting affects WASM only.
RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$PWD=/memoed --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo" \
 cargo build -p memoed-wasm --target wasm32-unknown-unknown --release --locked
target/tools/bin/wasm-bindgen --target nodejs --out-dir adapters/web/pkg target/wasm32-unknown-unknown/release/memoed_wasm.wasm
node scripts/core/check_wasm.cjs
# Browser-target glue is a separate distributable; generation is not browser execution.
target/tools/bin/wasm-bindgen --target web --out-dir target/web-pkg target/wasm32-unknown-unknown/release/memoed_wasm.wasm
python3 scripts/core/wasm_manifest.py
