#!/usr/bin/env bash
# M4-01 lane (d2): build the Companion for the fixed extension ID and deploy it
# to Firebase Hosting on the Spark project, then check the served headers.
#
#   MEMOED_FIREBASE_ACCOUNT=<deploying account> tools/chrome/deploy-companion.sh [--dry-run]
#
# Inputs (outside the repository, see tools/chrome/build-inputs.mjs):
#   MEMOED_LOCAL_FIREBASE_CONFIG  default ~/.config/memoed/chrome/build/firebase-web-options.json
#   MEMOED_CLOUD_OPTIONS          optional; default ~/.config/memoed/chrome/build/cloud-options.json if it exists
#   MEMOED_FIREBASE_ACCOUNT       the Firebase CLI account to deploy with (required unless --dry-run)
#   MEMOED_FIREBASE_PROJECT       default memoed-app-20261125
#   NODE_BIN                      directory of Node 26.13.1 (pinned toolchain)
#
# Refuses: an App Check debug build, a build whose extension origin is not the
# manifest key's ID, and a project that is not the submission project.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
project="${MEMOED_FIREBASE_PROJECT:-memoed-app-20261125}"
dry_run=false
[[ "${1:-}" == "--dry-run" ]] && dry_run=true
[[ "$project" == "memoed-app-20261125" ]] || { echo "refusing project $project" >&2; exit 2; }
# firebase-tools runs on the host Node (it does not load on Node 26); builds use the pinned Node.
host_path="$PATH"
if [[ -n "${NODE_BIN:-}" ]]; then PATH="$NODE_BIN:$PATH"; fi
[[ "$(node --version)" == "v26.13.1" ]] || { echo "Node 26.13.1 required (set NODE_BIN)" >&2; exit 2; }

export MEMOED_LOCAL_FIREBASE_CONFIG="${MEMOED_LOCAL_FIREBASE_CONFIG:-$HOME/.config/memoed/chrome/build/firebase-web-options.json}"
default_cloud="$HOME/.config/memoed/chrome/build/cloud-options.json"
if [[ -z "${MEMOED_CLOUD_OPTIONS:-}" && -f "$default_cloud" ]]; then export MEMOED_CLOUD_OPTIONS="$default_cloud"; fi
unset MEMOED_APPCHECK_DEBUG
# D-24: the submission build answers Korean questions only through the consented cloud page.
unset MEMOED_KOREAN_ON_DEVICE
MEMOED_CHROME_EXTENSION_ID="$(node "$root/tools/chrome/extension-key.mjs" id)"
export MEMOED_CHROME_EXTENSION_ID

identity="$(node "$root/apps/companion/build.mjs" | tail -n 1)"
node -e '
const id = JSON.parse(process.argv[1]);
if (id.extensionOrigin !== "chrome-extension://" + process.argv[2]) throw new Error("EXTENSION_ORIGIN_MISMATCH");
if (id.cloud && id.cloud.appCheckDebug !== false) throw new Error("APPCHECK_DEBUG_BUILD");
if (id.koreanOnDevice !== false) throw new Error("KOREAN_ON_DEVICE_BUILD");
console.log(JSON.stringify({files: Object.keys(id.files), extensionOrigin: id.extensionOrigin, cloud: id.cloud ?? null}));
' "$identity" "$MEMOED_CHROME_EXTENSION_ID"

if $dry_run; then echo "dry run: not deployed"; exit 0; fi
[[ -n "${MEMOED_FIREBASE_ACCOUNT:-}" ]] || { echo "set MEMOED_FIREBASE_ACCOUNT" >&2; exit 2; }
(cd "$root/apps/companion" && PATH="$host_path" firebase deploy --only hosting --project "$project" --account "$MEMOED_FIREBASE_ACCOUNT" --non-interactive)

base="https://$project.web.app"
for path in / /main.js /build-identity.json; do
  echo "== $base$path"
  curl -sS -o /dev/null -D - "$base$path" | grep -iE '^(HTTP/|content-security-policy|content-type|cross-origin-opener-policy|x-content-type-options|referrer-policy|cache-control|permissions-policy|location)'
done
if [[ -n "${MEMOED_CLOUD_OPTIONS:-}" ]]; then
  echo "== $base/cloud/"
  curl -sS -o /dev/null -D - "$base/cloud/" | grep -iE '^(HTTP/|content-security-policy|location)'
fi
curl -sS "$base/build-identity.json"
