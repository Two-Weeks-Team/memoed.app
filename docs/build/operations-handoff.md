# Public preview operations handoff

These are the latest recorded deployment identities. The web Worker serves the protected judge workspace from source [`fed3b24`](https://github.com/Two-Weeks-Team/memoed.app/commit/fed3b2444761c6c82db71873de876f10048b2498). The Companion runtime source remains [`eef85bc`](https://github.com/Two-Weeks-Team/memoed.app/commit/eef85bc1ef1254cce236b88126c0b246436487c4). The project owner accepted responsibility on November 29, 2026, for availability checks and recovery of these services through December 17, 2026, 07:00 KST. Live rollback rehearsal and new visitor Cloud sign-in, App Check, enrollment and generation were untested. Current access requirements are in the [getting-started guide](../user/getting-started.md) and [Cloud preview release](https://github.com/Two-Weeks-Team/memoed.app/releases/tag/v0.1.1-cloud-preview).

| Service | Last verified and previous recovery target | Status and failure diagnosis | Recovery and compatibility |
| --- | --- | --- | --- |
| Worker and DemoRoom | `memoed-web` serves 100% from version `a5ca4591-8f0b-4518-b015-24f4f52bd390`. The prior protected Worker is `1ea9f388-e86e-44d5-bc8b-412b3fff0303` at source `df13145`. | Check the [source revision](https://memoed.app/revision.txt), [public Capture preview](https://memoed.app/workspace/?view=capture), [For judge entry](https://memoed.app/for-judge/), and [Carmel guide](https://memoed.app/samples/carmel-guide). Without a session, the Capture preview opens and the bare workspace and legacy demo paths redirect to the judge entry. The judge ZIP, Companion and Authority routes require admission. | [Restore the prior Worker](#restore-the-worker). Preserve the existing `DEMO_ROOM` namespace and `demo-v1` migration. The prior protected Worker also requires a session to enter Capture. |
| Companion and Cloud Hosting | Site `memoed-app-20261125` live release `1795882332883000`, version `2c230cb4be24cfa5`, build identity SHA-256 `7c3c5ac64bde6e5b24a8752b9d3e97ce5dbba67507912248732b47ac6681326f`. Previous release `1795881116434000`, version `4d427fa92ab06a50`. | Check the [build identity](https://memoed-app-20261125.web.app/build-identity.json), [on-device entry](https://memoed-app-20261125.web.app/) and [Cloud entry](https://memoed-app-20261125.web.app/cloud/). A page or opener/channel failure points to Hosting, CSP or the extension pairing. Diagnose sign-in, App Check or enrollment rejection separately from Hosting health. | [Restore the prior Hosting version](#restore-hosting). Keep the HTTPS origin, CSP, extension ID and opener channel compatible with both preview packages. A Hosting restore serves prior site files and configuration while Firebase Auth, App Check, Firestore and Authority enrollment retain their current state. |
| Authority | Healthy at the November 29, 2026, 10:13–10:15 KST read-only inspection, with restart count 0. The [verified baseline](#current-authority-baseline) records the running image, applied policy and originals volume. | [`/healthz`](https://api.memoed.app/healthz) returned HTTP 200 with `{"status":"ok"}`. HTTP 200 establishes transport reachability. For unhealthy responses, check the HTTPS proxy and container health. Cloud requests depend on Auth, App Check, enrollment and the applicable policy. See the [Authority contract](../execution/v5.5/web-question-authority-contract.md). | [Inspect and recover Authority](#inspect-and-recover-authority). The retained prior image and catalog have unverified compatibility with current Android hybrid v2 records. Preserve the originals volume, Firestore project and schema, policy, enrollment and revocations. The Cloud preview references `web-text-plan-policy` and `web-text-explain-policy`. |

## Restore the Worker

From `apps/web`, use the authorized deployment account and the pinned Wrangler installation. Check that the recorded prior version is still available and uses the same class, binding and migration before restoring. This restores the previous protected Worker and preserves the room’s stored state. Capture requires a session on that version. After recovery, check the active revision and test both the invitation and anonymous access. [Cloudflare rollback reference](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/).

```sh
npx --no-install wrangler deployments status --name memoed-web
npx --no-install wrangler rollback 1ea9f388-e86e-44d5-bc8b-412b3fff0303 --name memoed-web
```

## Restore Hosting

Use the authorized Hosting account. Confirm the prior version is still retained on the same site. Restoring it creates a new live release that points to the prior version. Recheck the build identity and both entry pages, then check that the installed extension can return to its saved original. [Firebase Hosting version and rollback reference](https://firebase.google.com/docs/hosting/manage-hosting-resources#clone-a-version-from-one-channel-to-another).

```sh
firebase hosting:clone memoed-app-20261125@4d427fa92ab06a50 memoed-app-20261125:live \
  --project memoed-app-20261125
```

## Inspect and recover Authority

### Current Authority baseline

- **Image** — Local tag `memoed-authority:90f28073607f`, image ID `sha256:76ca13b42538c36e5984041a974d31029bffdf5caf057f7c591455c0d6fdca2b`, with no repository digest. Its source revision `90f28073607f616102ec4072b8abe5478d916cd7` matches the Authority code and Compose configuration in public runtime `eef85bc`. Image reproducibility was untested.
- **Policy** — The host file, mounted catalog and pinned SHA-256 match `20ccb60feacab64c8f7b85ea79be92287b85c5727de8d8aaf0c1e3e1f4ba650d` for the active 17-policy catalog.
- **Originals** — The named volume `memoed-authority-originals` is mounted read-write at `/var/lib/memoed/originals` for Selected Sync original media.
- **Prior recovery material** — Retained tag `memoed-authority:c20e405de54b` and 16-policy catalog SHA-256 `934bc56ef84450b509fec43cca272bdf8934aebe2f8dc85a19b7dc31043ea32c` predate Android hybrid v2 receipts, its policy and reservation handling. Compatibility with records already written by the current version is unverified, so keep this pair out of automatic rollback. Live rollback was untested.

### Verification and recovery commands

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

## Judge workspace release

Use the verified judge release package and the production Firebase Web application assigned to this review. See [Judge workspace evidence](../evidence/judge-access.md) for the live access and installed-extension checks. The active deployment provides the workspace and on-device Companion. The cloud route requires an approved cost boundary, the production Auth and reCAPTCHA domain, and matching Authority admission.

1. Before rollout, record the current Worker version and Authority image digest. Retain the Worker and its Durable Object binding, the Authority policy catalog and the Originals volume for recovery.
2. Verify the Firebase Auth authorized domain, Auth handler, and reCAPTCHA Enterprise site for `memoed.app`. Confirm App Check and Web requester registration use the same Web app ID. Confirm the configured cloud model is available within the approved Firebase project’s free limits before making a live call.
3. Build the Chrome ZIP with `MEMOED_JUDGE_WORKSPACE_ORIGIN=https://memoed.app`. Calculate SHA-256 and set `MEMOED_JUDGE_PACKAGE` and `MEMOED_JUDGE_PACKAGE_SHA256`. Set the public configuration paths `MEMOED_LOCAL_FIREBASE_CONFIG` and `MEMOED_CLOUD_OPTIONS` and run the Web build with `MEMOED_JUDGE_RELEASE=1`. App Check debug must be off. Run Wrangler with `--dry-run` against the exact build.
4. Configure the matching private `MEMOED_JUDGE_AUTHORITY_PROXY_KEY` in Worker secrets and the Authority server. Apply the Authority change before switching Worker traffic. Set `MEMOED_JUDGE_WEB_OPERATOR_UIDS` only for existing, verified operator accounts that need the legacy direct Web route. Check a new account cannot enroll directly.
5. Provision a random invitation code. Put its SHA-256 in `MEMOED_JUDGE_CODE_SHA256`, a separate signing secret in `MEMOED_JUDGE_SESSION_KEY`, and the agreed end in `MEMOED_JUDGE_ACCESS_END_UTC`. Keep request URLs for the entry route out of access logs, analytics, and exception reports. Send the full invitation link through the Devpost private testing instructions.
6. From a clean desktop Chrome profile, verify the clean URL, installed ZIP, real saved passage, explicit consent, and the same question in each supported execution mode. Record the observed inference source, token measurement, and original check. A clean Windows profile also needs installation and original handoff verification.

To stop judge admissions, disable the invitation by rotating the code hash and session key or ending access. Revert the Worker deployment and then the compatible Authority build using the recovery procedures above. Recheck the public landing page, the legacy release and Authority health. Preserve existing data and revocations during the recovery.
