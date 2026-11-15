#!/usr/bin/env bash
# Runs only in the owned ephemeral container; no host credentials or Docker socket are mounted.
set -euo pipefail
trap 'exit 130' INT TERM
trap 'chown -R "$MEMOED_HOST_UID:$MEMOED_HOST_GID" /tmp/memoed-local-ci-linux/source /evidence' EXIT
apt-get update
apt-get install -y --no-install-recommends python3 python3-venv default-jdk-headless unzip
python3 -m venv /tmp/memoed-ci-python
export PATH="/tmp/memoed-ci-python/bin:$PATH"
export PIP_CONFIG_FILE=/dev/null
export PIP_CACHE_DIR=/tmp/memoed-pip-cache
python -m pip install --disable-pip-version-check --only-binary=:all: --require-hashes -r requirements-ci.txt
export JAVA_HOME="$(dirname "$(dirname "$(readlink -f "$(command -v javac)")")")"
export CARGO_HOME=/tmp/memoed-cargo-home
export npm_config_cache=/tmp/memoed-npm-cache
git config --global --add safe.directory /tmp/memoed-local-ci-linux/source
node_archive=node-v26.13.1-linux-arm64.tar.xz
curl -fsSL "https://nodejs.org/dist/v26.13.1/$node_archive" -o "/tmp/$node_archive"
curl -fsSL https://nodejs.org/dist/v26.13.1/SHASUMS256.txt -o /tmp/node-sha256.txt
(cd /tmp && awk '$2 == "node-v26.13.1-linux-arm64.tar.xz"' node-sha256.txt | sha256sum -c -)
tar -xJf "/tmp/$node_archive" -C /tmp
export PATH="/tmp/node-v26.13.1-linux-arm64/bin:$PATH"
rustc --version
cargo --version
node --version
python3 --version
java -version
cargo fmt --all --check
cargo test --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo build -p memoed-native -p memoed-cli --locked
python3 scripts/core/check_consumers.py
python3 scripts/core/example_flow.py
bash scripts/core/check_native_examples.sh
python3 scripts/core/install_kotlin.py
bash scripts/core/check_kotlin.sh
rustup target add --toolchain 1.100.0 wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked --root target/tools
bash scripts/core/check_wasm.sh
python3 -m unittest discover -s scripts/core/browser -p test_serve.py -v
node --check scripts/core/browser/run.mjs
npm ci --prefix scripts/core/sdk-smoke --ignore-scripts --no-audit --no-fund
npm ci --prefix adapters/windows/companion --ignore-scripts --no-audit --no-fund
node --test scripts/core/sdk-smoke/*.test.mjs
node --check scripts/core/sdk-smoke/run.mjs
python3 -m unittest discover -s scripts/core -p 'test_*.py' -v
python3 -m unittest discover -s scripts/tests -v
python3 -m unittest discover -s ios-lab/tools/bench/tests -v
python3 -m unittest discover -s ios-lab/Bench/Tests -v
python3 scripts/check_repository.py
node scripts/core/runtime_campaign.mjs --seeds 100 --output /evidence/runtime-campaigns
npm ci --prefix docs-site --ignore-scripts --no-audit --no-fund
python3 docs-site/build.py
python3 docs-site/verify.py
node --test docs-site/local-sdk.test.mjs
node --check docs-site/site/app.mjs
node --check scripts/core/browser-journal/test.mjs
node --check adapters/web/indexeddb-journal.mjs
WRANGLER_SEND_METRICS=false node docs-site/node_modules/wrangler/bin/wrangler.js deploy --config docs-site/wrangler.jsonc --dry-run
npm ci --prefix scripts/firebase-live --ignore-scripts --no-audit --no-fund
(cd scripts/firebase-live && npm test && npx --no-install esbuild browser-entry.mjs --bundle --format=esm --platform=browser --outfile=/evidence/firebase-browser-bundle.js)
python3 scripts/core/stress_core.py --seeds 100 --output /evidence/core-campaigns
python3 scripts/core/mutation_controls.py --output /evidence/mutations
