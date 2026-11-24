# Memoed web

The landing page at `/` introduces capture, memory and preparation. `/workspace/` opens a browser-local workspace with sample records. Personal recordings, photos and notes persist in the browser that captured them.

From `apps/web`, use the repository's CI Node version (26.13.1).

```sh
npm ci
npm run build
npx wrangler dev --local
```

Open the URL printed by Wrangler. Edit the pages in `src/` and their media in `assets/`. The build includes the shared product fixtures listed in `scripts/manifest.mjs`.

### Deployment

The **Memoed web** GitHub workflow builds the site and tests it in Chromium on web-related pull requests. After a merge to `main`, the same checks run on the merged revision, then publish the tested files to the `memoed-web` Cloudflare Worker on [memoed.app](https://memoed.app/). To redeploy the current `main`, run that workflow manually.

The `memoed-web-production` GitHub environment holds the `CLOUDFLARE_ACCOUNT_ID` variable and the `CLOUDFLARE_API_TOKEN` secret. The existing proxied apex DNS records support the Worker route in `wrangler.jsonc`. The workflow checks the served commit at `/revision.txt` after deployment.
