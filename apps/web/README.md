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

For the independent legacy room tests, run `npx wrangler dev --local --host 127.0.0.1 --var MEMOED_LEGACY_DEMO_LOCAL:1`. The hosted `/demo/` entry forwards to the judge workspace. In the local room on supported desktop Chrome, prepare the English on-device model before starting, open **Dawn at Carmel** and select **View answer’s original** after answering. [Corpus sources and rights](assets/demo/CC0.md).

Run `npm run test:demo` for corpus integrity, room policy and AI question boundary tests. With the local Worker running, run `node tests/demo-ai-browser.mjs http://127.0.0.1:8789 --correction-only` to verify the correction interface without generating an answer. Substitute the URL printed by Wrangler. [Browser verification](../../docs/evidence/demo.md#reproduce).

### Deployment

Use the existing `memoed-web` Worker account to deploy a verified build. `wrangler.jsonc` routes `/api/demo/*` to one SQLite-backed room and serves the site and corpus as static assets. Provide the deployment account and authentication through your approved Wrangler environment. Set `dist/revision.txt` to the verified source commit before deploying, then confirm it and the demo seed on the live domain. [Deployment and rollback guidance](../../docs/build/deployment.md).

For recovery across the initial room migration, redeploy the archived static site with the applied migration and `DemoRoom` class intact. Use a Worker entry point that serves only the archived assets. [Cloudflare rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings).
