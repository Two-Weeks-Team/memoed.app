# Package and deploy the supporting services

Build from a pinned source commit. Run the commands below against your own authorized staging services. The published website at [memoed.app](https://memoed.app/) provides the Memoed introduction.

For the current public deployments, compatible recovery targets and service checks, see the [operations handoff](operations-handoff.md).

## Companion

Build the Core WASM as described in the [Chrome guide](../../apps/chrome/README.md#build). Use an authorized Firebase Web app and an HTTPS origin you control. The origin must retain the opener and deliver the document directly. The Hosting configuration includes `frame-ancestors 'none'` for the Companion.

```sh
npm --prefix apps/companion ci
npm --prefix apps/companion run build
npm --prefix apps/companion test
```

For extension integration, export `MEMOED_CHROME_EXTENSION_ID` and point `MEMOED_LOCAL_FIREBASE_CONFIG` at a local JSON file containing Web app options `apiKey`, `appId` and `projectId`. To include the cloud page, supply `MEMOED_CLOUD_OPTIONS` from an authorized environment and configure the separate Cloud URL when building the extension. Confirm the generated `dist/build-identity.json` and inspect the response's CSP and opener behavior before installing the extension on a fresh Chrome profile.

Use the tracked [Hosting configuration](../../apps/companion/firebase.json) and an authorized Firebase CLI session. After building with the intended config, deploy from `apps/companion` with `firebase deploy --only hosting --project "$MEMOED_STAGING_FIREBASE_PROJECT"`. Keep the previous tested artifact and Hosting release so an authorized operator can restore it if the new version breaks the handoff or original return. Verify the source and the actual on-device or consented cloud result after the change.

The [live Companion build identity](https://memoed-app-20261125.web.app/build-identity.json) includes its HTML, scripts, and same-origin stylesheet. The v0.1.0 release manifest records the files and observed results from the original verification. Use the live identity to inspect the currently served files.

The recorded Chrome cloud batch used an earlier Companion Hosting build. Verify the hosted revision and extension package together for any new release. The private article used in that experiment is unavailable to visitors.

The [v0.1.0 on-device ZIP](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.0) uses the existing static Companion at `https://memoed-app-20261125.web.app/`. The asset manifest records the verified Hosting hashes. A compatible browser downloads and runs its own model. Keep the known Hosting release available for rollback and check those hashes plus the [Carmel walkthrough](../demo/README.md#judge-walkthrough) after a change.

## Authority

From the repository root:

```sh
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target test .
docker buildx build --platform linux/amd64 -f deploy/server/Dockerfile --target runtime --load -t memoed-authority:local .
docker run --rm memoed-authority:local node deploy/transport-smoke.mjs --self
```

Use the [configuration example](../../deploy/server/.env.example) and the [policy example](../../deploy/server/config/policies.example.json) as templates. Inject authorized service credentials at deployment, persist the original-media volume, and use the deployment guide for Compose, HTTPS and HTTP smoke checks. A transport health response verifies service reachability. A registered client and a model result are required to verify inference.

Record the image digest, public policy identifiers and hashes, and the exact client package used. Keep the previous compatible image and configuration, and recheck both transport and one real agreed use case after any rollback. Verify persistent volume and schema compatibility before switching an image.

## Landing and sample workspace

Build with the [web app instructions](../../apps/web/README.md). The Worker serves the landing page, the browser-local sample workspace and the Coastal journeys demo. The demo lease uses a SQLite Durable Object and its model route uses the bundled Companion SDK and Core WASM. Check the served source revision, `/`, `/workspace/` and `/demo/` in a fresh browser profile. On supported desktop Chrome, prepare the model, ask about a saved text, and verify the linked original. Confirm a waiting browser can enter once the current visitor ends the demo.

For staging, use a separate Worker route and authorized deployment credentials outside the repository. Archive the prior site output and deployment identity before the first room migration. [Web deployment and recovery](../../apps/web/README.md#deployment).

The workspace includes [synthetic sample images and their provenance](../assets/web-samples.md).
