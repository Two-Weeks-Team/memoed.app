# Memoed web

The landing page at `/` introduces Firebase AI Logic, capture, memory and preparation. [Open Preview](https://memoed.app/workspace/?view=capture) opens the browser-local Capture preview. Landing links pass `preview=1` to open the shared sample originals and preparations. The hosted **For judge** page offers public setup for Chrome, Android, and iPhone. Private invitations admit reviewers into the judge workspace. Personal captures remain in the browser that created them.

The hosted `/demo/` route forwards to the judge entry. The local regression room contains the Coastal journeys fixtures. See [judge setup](../../docs/user/getting-started.md#judge-access).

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

Use the existing `memoed-web` Worker account and the verified release build. Set `MEMOED_JUDGE_RELEASE=1` when building the hosted review, with the correct ZIP, SHA-256, and Firebase configuration. Record the serving source in `dist/revision.txt` and verify the deployed identity from a clean browser. [Judge release and recovery](../../docs/build/operations-handoff.md#judge-workspace-release).

For recovery across the initial room migration, redeploy the archived static site with the applied migration and `DemoRoom` class intact. Use a Worker entry point that serves only the archived assets. [Cloudflare rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings).
