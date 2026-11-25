# Memoed for Chrome

Load the built Manifest V3 extension from `apps/chrome/dist` in Chrome Developer mode. The toolbar action opens Memoed and grants access to the current tab. Select a passage within a paragraph and choose **Save to Memoed** from the context menu, or use **Save selection** in the side panel. Saved passages are stored as reading references in this Chrome profile.

**Open original** returns to the stored URL. If Chrome opens a new tab, click the Memoed toolbar button on that page and use **Locate passage**. Memoed highlights the verbatim quote only when its saved surrounding text identifies one live occurrence. If the page changed or several passages match, the saved quote stays available.

**Find evidence** checks the readable article or a selected saved passage using Core WASM. **Ask about passage** narrows the scope to one saved quote. A configured Companion can continue that same question on the device. Review the question and reading there and click **Continue on this device**. **Stop question** closes the return and cancels in-flight work. The fallback is still the scoped reading evidence.

## Build

Use Rust 1.100.0 with `wasm32-unknown-unknown`, wasm-bindgen CLI 0.2.130, and Node 26.13.1 with npm 11.20.0. Run these commands from the repository root.

```sh
cargo build --locked -p memoed-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir target/web-pkg target/wasm32-unknown-unknown/release/memoed_wasm.wasm
npm --prefix apps/chrome ci
npm --prefix apps/chrome run build
```

`MEMOED_WASM_DIR` can point to the generated web-target glue and binary. The build bundles these bytes and reuses the approved preview stylesheet and icons. The extension has no broad host grants, page-wide background injection, or remote scripts.

For a trusted HTTPS Companion build, set `MEMOED_COMPANION_URL` to its full HTTPS document URL during the extension build. Use the installed extension's 32-letter ID as `MEMOED_CHROME_EXTENSION_ID` during `npm --prefix apps/companion run build`. The HTTPS document must retain the opener across the navigation, serve without redirects, and enforce `Content-Security-Policy: frame-ancestors 'none'`. The bundled page enforces `connect-src 'none'` for the on-device route.

`MEMOED_LOCAL_FIREBASE_CONFIG` is an optional local file of trusted Firebase Web app options with exactly `apiKey`, `appId`, and `projectId`. The file path, ID tokens, App Check tokens, signing credentials and authority keys do not belong in source control. The Companion requires those app options and a ready, supported English-language model before it runs. The SDK config is compiled only into the Companion. With the options absent, the local TLS return can report unavailable and the saved reading stays accessible.

### Fixed extension ID

`manifest.json` carries the public `key`, so the unpacked extension ID is `oapmbcnpgnghjcnlpmhjigfjfnhmdlgp` on every machine. Build the Companion with that ID. `node tools/chrome/extension-key.mjs id` prints it. The private key stays outside the repository (`~/.config/memoed/chrome/extension-key.pem`). It is needed only to pack a `.crx`; `create` and `write-manifest` replace the key.

### Cloud route

A build can also offer **Ask Gemini in the cloud instead…** next to the on-device route. Set `MEMOED_COMPANION_CLOUD_URL` to the separate cloud page (`/cloud/`) during the extension build, and `MEMOED_CLOUD_OPTIONS` during the Companion build. The cloud page sends the question and reading to Gemini through Firebase AI Logic only after two steps. First, the side panel shows what will be sent and asks for consent; **Not now** sends nothing. Second, the cloud page needs its own consent tick and a click on **Sign in and send to Gemini**. **Withdraw consent** stops before the next server step or model call. The on-device page keeps `connect-src 'none'` and contains no cloud code.

Each cloud step is granted by the Memoed authority under the [web question authority contract](../../docs/execution/v5.5/web-question-authority-contract.md). A non-extractable WebCrypto key signs requests and outcomes. App Check uses reCAPTCHA Enterprise. Measurement events stay with the extension.

### M4-01 tools

Run these with Node 26.13.1 from the repository root. They keep inputs and evidence outside the repository.

| Command | Purpose |
|---|---|
| `node tools/chrome/build-inputs.mjs web-config` | Writes `apiKey`, `appId` and `projectId` from the registered Web app config to `~/.config/memoed/chrome/build/firebase-web-options.json` |
| `node tools/chrome/build-inputs.mjs cloud-options --authority-origin … --app-check-site-key … --plan ID:SHA256 --explain ID:SHA256` | Writes the cloud page options |
| `MEMOED_FIREBASE_ACCOUNT=… NODE_BIN=… tools/chrome/deploy-companion.sh [--dry-run]` | Builds the Companion for the fixed ID, deploys it to Firebase Hosting (`apps/companion/firebase.json`) and prints the served headers |
| `node tools/chrome/prepare-nano.mjs check\|open` | Checks host conditions and opens a page where a person clicks to start the Gemini Nano download in the evidence profile |
| `node tools/chrome/run-cases.mjs --list` / `--case CHR-LOCAL …` | Runs one real CHR-* or EXT-* case in branded Chrome with a per-run NetLog. It writes the run record, the network file and a row in the frozen evidence CSV layout |

## Tests

Build the Core WASM as above, then build the CLI and run the tests.

```sh
cargo build --locked -p memoed-cli
npm --prefix apps/companion ci
npm --prefix apps/chrome test
npm --prefix apps/companion test
npm --prefix apps/chrome run test:browser
```

The browser suite uses Playwright's installed Chromium with a clean profile and ephemeral loopback HTTP/TLS servers. Set `MEMOED_CHROME_BINARY` to test another local Chrome executable that supports the Extensions CDP commands. Tests use synthetic article data and the synthetic model test supplies only fixture app options. [Acceptance checklist](Acceptance.md)
