# Memoed web

The landing page at `/` introduces capture, memory and preparation. `/workspace/` opens a browser-local workspace with sample records. Personal recordings, photos and notes persist in the browser that captured them.

`/demo/` opens Coastal journeys, a collection of 140 CC0 references and 30 authored fictional records. The room admits one visitor at a time. Search, original access and preparation work in a regular browser. Supported desktop Chrome can also answer an English question about an opened text original on the device. Demo notes, corrections and answers live only in the temporary session.

Generate the browser-target Core WASM with the first two commands in the [Chrome build guide](../chrome/README.md#build). Then, from the repository root, use Node 26.13.1 and npm 11.20.0.

```sh
npm --prefix apps/companion ci
cd apps/web
npm ci
npm run build
npx wrangler dev --local
```

Open the URL printed by Wrangler. Edit the pages in `src/` and their media in `assets/`. The build includes the shared product fixtures listed in `scripts/manifest.mjs`.

Open `/demo/` at the local URL to try the coastal collection in your own SQLite-backed room. In a supported desktop Chrome profile, use **Prepare English on-device model** before **Start demo**. Choose **Dawn at Carmel**, open its original, ask an English question, then select **View answer’s original**. After saving a correction, compare it with the saved original. The question form is available for uncorrected text originals. The demo uses the Companion’s Firebase AI Logic local route with Core WASM. It uses no Firebase project credentials and makes no cloud inference requests. For the separate installed extension path, see the [Carmel guide](../../docs/demo/README.md#judge-walkthrough). [Corpus sources and rights](assets/demo/CC0.md).

Run `npm run test:demo` for corpus integrity, room policy and AI question boundary tests. With the local Worker running, run `node tests/demo-ai-browser.mjs http://127.0.0.1:8789 --correction-only` to verify the correction interface without generating an answer. Substitute the URL printed by Wrangler. [Browser verification](../../docs/evidence/demo.md#reproduce).

### Deployment

Use the existing `memoed-web` Worker account to deploy a verified build. `wrangler.jsonc` routes `/api/demo/*` to one SQLite-backed room and serves the site and corpus as static assets. Provide the deployment account and authentication through your approved Wrangler environment. Set `dist/revision.txt` to the verified source commit before deploying, then confirm it and the demo seed on the live domain. [Deployment and rollback guidance](../../docs/build/deployment.md).

For recovery across the initial room migration, redeploy the archived static site with the applied migration and `DemoRoom` class intact. Use a Worker entry point that serves only the archived assets. [Cloudflare rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings).
