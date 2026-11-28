# Memoed web

The landing page at `/` introduces capture, memory and preparation. `/workspace/` opens a browser-local workspace with sample records. Personal recordings, photos and notes persist in the browser that captured them.

`/demo/` opens Coastal journeys, a collection of 140 CC0 references and 30 authored fictional records. The room admits one visitor at a time. You can search the collection, check a saved original and update a preparation. Demo changes live in temporary storage for that session.

From `apps/web`, use the repository's CI Node version (26.13.1).

```sh
npm ci
npm run build
npx wrangler dev --local
```

Open the URL printed by Wrangler. Edit the pages in `src/` and their media in `assets/`. The build includes the shared product fixtures listed in `scripts/manifest.mjs`.

Open `/demo/` on the local URL to try the full coastal collection in your own local room. The local process provides its own SQLite Durable Object. For the installed Chrome extension and on-device AI walkthrough, see the [Carmel guide](../../docs/demo/README.md#judge-walkthrough). [Corpus sources and rights](assets/demo/CC0.md).

### Deployment

Use the existing `memoed-web` Worker account to deploy a verified build. `wrangler.jsonc` routes `/api/demo/*` to one SQLite-backed room and serves the site and corpus as static assets. Provide the deployment account and authentication through your approved Wrangler environment. Set `dist/revision.txt` to the verified source commit before deploying, then confirm it and the demo seed on the live domain. [Deployment and rollback guidance](../../docs/build/deployment.md).

For recovery across the initial room migration, redeploy the archived static site with the applied migration and `DemoRoom` class intact. Use a Worker entry point that serves only the archived assets. [Cloudflare rollback limits](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings).
