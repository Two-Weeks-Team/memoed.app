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
