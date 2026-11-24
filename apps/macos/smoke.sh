#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

app="$PWD/target/m2-04/DerivedData/Build/Products/Debug/Memoed.app"
marker="$(mktemp "$PWD/target/m2-04/ui-smoke.XXXXXXXX")"
trap 'rm -f "$marker"' EXIT
open -g -n -W "$app" --args --synthetic-ui-smoke "$marker"
test -s "$marker"
cat "$marker"
