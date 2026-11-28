# Public preview operations handoff

These are the latest recorded deployment identities. The web and Companion runtime source is [`eef85bc`](https://github.com/Two-Weeks-Team/memoed.app/commit/eef85bc1ef1254cce236b88126c0b246436487c4). **Operations owner acceptance is pending.** Live rollback rehearsal and new visitor Cloud sign-in, App Check, enrollment and generation were untested. Current access requirements are in the [getting-started guide](../user/getting-started.md) and [Cloud preview release](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.1-cloud-preview).

| Service | Last verified and previous recovery target | Status and failure diagnosis | Recovery and compatibility |
| --- | --- | --- | --- |
| Worker and DemoRoom | `memoed-web` serves 100% from Worker version `4c66db85-fff9-4bbf-9177-a69faa0838ba`. The previous version is `00fe6950-5260-469f-9305-e7e9ac4362f8` at source `fddfe5c`. | Check the [source revision](https://memoed.app/revision.txt), [demo entry](https://memoed.app/demo/) and [room status](https://memoed.app/api/demo/status). An active lease, an idle warning and a brief reset are expected. Repeated route errors, a revision mismatch or a reset that fails to clear warrant checking the Worker deployment and room logs. | [Restore the prior Worker](#restore-the-worker). Both versions use the `DEMO_ROOM` binding and `demo-v1` SQLite migration. Preserve room state and the one-visitor lease. [Web deployment guide](../../apps/web/README.md#deployment). |
| Companion and Cloud Hosting | Site `memoed-app-20261125` live release `1795882332883000`, version `2c230cb4be24cfa5`, build identity SHA-256 `7c3c5ac64bde6e5b24a8752b9d3e97ce5dbba67507912248732b47ac6681326f`. Previous release `1795881116434000`, version `4d427fa92ab06a50`. | Check the [build identity](https://memoed-app-20261125.web.app/build-identity.json), [on-device entry](https://memoed-app-20261125.web.app/) and [Cloud entry](https://memoed-app-20261125.web.app/cloud/). A page or opener/channel failure points to Hosting, CSP or the extension pairing. Diagnose sign-in, App Check or enrollment rejection separately from Hosting health. | [Restore the prior Hosting version](#restore-hosting). Keep the HTTPS origin, CSP, extension ID and opener channel compatible with both preview packages. A Hosting restore serves prior site files and configuration while Firebase Auth, App Check, Firestore and Authority enrollment retain their current state. |
| Authority | [`/healthz`](https://api.memoed.app/healthz) returned HTTP 200 with `{"status":"ok"}`. The running image ID, repository digest, applied catalog hash and mounted volume are unconfirmed. Historical tag `memoed-authority:b824e2b03ec9` needs an immutable match and compatibility check before use as a recovery target. | An unhealthy response calls for checking the HTTPS proxy and container health. HTTP 200 establishes transport reachability. Cloud requests still depend on Auth, App Check, enrollment and the applicable policy. See the [Authority contract](../execution/v5.5/web-question-authority-contract.md). | [Inspect and recover Authority](#inspect-and-recover-authority). Preserve the named originals volume, Firestore project and schema, current verified policy catalog, enrollment and revocations. The Cloud preview references `web-text-plan-policy` and `web-text-explain-policy`. |

## Restore the Worker

From `apps/web`, use the authorized deployment account and the pinned Wrangler installation. Check that the recorded prior version is still available and uses the same class, binding and migration before restoring. The rollback changes code and assets while the room retains its stored state. Afterward, confirm the revision and room status from a fresh tab. [Cloudflare rollback reference](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).

```sh
npx --no-install wrangler deployments status --name memoed-web
npx --no-install wrangler rollback 00fe6950-5260-469f-9305-e7e9ac4362f8 --name memoed-web
```

## Restore Hosting

Use the authorized Hosting account. Confirm the prior version is still retained on the same site. Restoring it creates a new live release that points to the prior version. Recheck the build identity and both entry pages, then check that the installed extension can return to its saved original. [Firebase Hosting version and rollback reference](https://firebase.google.com/docs/hosting/manage-hosting-resources#clone-a-version-from-one-channel-to-another).

```sh
firebase hosting:clone memoed-app-20261125@4d427fa92ab06a50 memoed-app-20261125:live \
  --project memoed-app-20261125
```

## Inspect and recover Authority

From the deployed Compose directory, an authorized host operator can retrieve the running container's image ID, any repository digests, the originals mount and the policy hash. The hash check fails if the mounted catalog differs from the runtime's pinned hash. A locally loaded image can have an image ID and no repository digest.

```sh
(
  set -eu
  container=$(docker compose ps -q authority)
  image_id=$(docker inspect --format '{{.Image}}' "$container")
  docker image inspect --format '{{.Id}} {{json .RepoDigests}}' "$image_id"
  docker inspect --format '{{range .Mounts}}{{if eq .Destination "/var/lib/memoed/originals"}}{{.Type}} {{.Name}} {{.Destination}}{{end}}{{end}}' "$container"
  docker compose exec -T authority node -e '
    const bytes = require("node:fs").readFileSync(process.env.MEMOED_POLICY_CATALOG_FILE)
    const hash = require("node:crypto").createHash("sha256").update(bytes).digest("hex")
    if (hash !== process.env.MEMOED_POLICY_CATALOG_SHA256) throw new Error("Policy catalog hash mismatch")
    console.log(hash)
  '
)
```

Before recovery, verify a locally retained prior image against its recorded immutable ID and check its compatibility with the mounted catalog, the Firestore schema and the existing `memoed-authority-originals` volume. Set both variables below from that verified recovery record. Keep the current Compose project and mounts. After recovery, check container health and run the [transport smoke probe](../../deploy/server/README.md#배포-구조). [Docker Compose reference](https://docs.docker.com/reference/cli/docker/compose/up/).

```sh
(
  set -eu
  : "${MEMOED_VERIFIED_AUTHORITY_TAG:?set the verified prior local image tag}"
  : "${MEMOED_VERIFIED_AUTHORITY_ID:?set its recorded immutable image ID}"
  image_id=$(docker image inspect --format '{{.Id}}' "memoed-authority:${MEMOED_VERIFIED_AUTHORITY_TAG}")
  test "$image_id" = "$MEMOED_VERIFIED_AUTHORITY_ID"
  MEMOED_AUTHORITY_IMAGE_TAG=$MEMOED_VERIFIED_AUTHORITY_TAG \
    docker compose up -d --wait --no-deps --no-build --pull never authority
)
```
