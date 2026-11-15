# Memoed Core developer guide

An assets-only Cloudflare Worker with an executable Rust WebAssembly example. The site contains purpose, architecture, five platform quick starts, exact SDK differences, workflows, failure/recovery, API contracts and source-specific verification status.

```sh
# From repository root, with Rust1.100.0 and Node26.13.1 selected:
cargo build -p memoed-cli -p memoed-native --locked
bash scripts/core/check_wasm.sh
npm ci --prefix scripts/core/sdk-smoke --ignore-scripts --no-audit --no-fund
npm ci --prefix docs-site --ignore-scripts --no-audit --no-fund
npm run build --prefix docs-site
npm run verify --prefix docs-site
npm run check --prefix docs-site
npm run dev --prefix docs-site
```

The builder verifies the exact Rust source/lock tree against the generated WASM manifest, then copies only named public assets. It rejects stale WASM and records hashes/source identity/dirty status. The verification gate checks every asset hash, local link, required section, platform panel and credential/private marker, including the WASM bytes. The optional local example bundles the locked public Firebase Web13.3.0 SDK with its license and retained notices. Account credentials, original personal media, handoffs and private experiment logs never enter the distribution.

The default walkthrough executes the actual core with clearly named synthetic SDK and in-memory Store ports. A separate opt-in example makes at most one actual local SDK generation on an already-ready branded Chrome model; it blocks cloud, starts no download, exposes cancellation and uses synthetic in-memory authority/Store. Unsupported hosts run no SDK operation. Full task, cancellation/UNKNOWN, raw JSON errors, tabs, keyboard navigation and source loading need actual browser checks; a successful build or deploy command is insufficient. The final published build must identify the source actually tested in GitHub CI, and be checked again at its deployed URL.

Wrangler4.162.0 and [esbuild0.28.2](https://github.com/evanw/esbuild/releases/tag/v0.28.2) are exact in the npm lock. The bundler release was checked against the official current stable release on 15 November2026; Firebase13.3.0 comes from the separate exact SDK lock. `wrangler.jsonc` names the isolated documentation Worker. It does not configure Firebase, enable paid bindings, deploy a model backend or alter other Workers. Authorized publication uses `npm run deploy --prefix docs-site` only after the final source gates and independent review.

Visual direction: a calm technical guide, ink-tinted surfaces, a single teal accent, a visible Core/Shell boundary and a real effect trace. The layout follows craft guidance from Damir Sokolovsky's [unslop](https://heydamir.design/unslop), licensed CC BY4.0; no story video or generated marketing visual is included.
