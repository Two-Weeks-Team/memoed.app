#!/usr/bin/env bash
set -euo pipefail
cargo build -p memoed-wasm --target wasm32-unknown-unknown --locked
target/tools/bin/wasm-bindgen --target nodejs --out-dir adapters/web/pkg target/wasm32-unknown-unknown/debug/memoed_wasm.wasm
node scripts/core/check_wasm.cjs
# Browser-target glue is a separate distributable; generation is not browser execution.
target/tools/bin/wasm-bindgen --target web --out-dir target/web-pkg target/wasm32-unknown-unknown/debug/memoed_wasm.wasm
