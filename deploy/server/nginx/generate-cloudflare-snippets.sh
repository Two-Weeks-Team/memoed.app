#!/bin/sh
# Writes both nginx snippets used by api.memoed.app.conf from one range list, so the
# origin allowlist (geo) and the trusted real-IP sources can never drift apart.
#   generate-cloudflare-snippets.sh <ranges file> <output dir>
# Refresh the list first with:
#   { curl -fsS https://www.cloudflare.com/ips-v4; echo; curl -fsS https://www.cloudflare.com/ips-v6; } > cloudflare-ips.txt
set -eu
list=${1:?ranges file}
out=${2:?output directory}
ranges=$(grep -Ev '^[[:space:]]*(#|$)' "$list")
[ -n "$ranges" ] || { echo "no ranges in $list" >&2; exit 1; }
for range in $ranges; do
  printf '%s\n' "$range" | grep -Eq '^[0-9A-Fa-f.:]+/[0-9]{1,3}$' || { echo "not a CIDR range: $range" >&2; exit 1; }
done
{
  echo "# Generated from $(basename "$list") by generate-cloudflare-snippets.sh. Do not edit."
  for range in $ranges; do echo "$range 1;"; done
} > "$out/memoed-cloudflare-ips.geo"
{
  echo "# Generated from $(basename "$list") by generate-cloudflare-snippets.sh. Do not edit."
  for range in $ranges; do echo "set_real_ip_from $range;"; done
  echo "real_ip_header CF-Connecting-IP;"
  echo "real_ip_recursive on;"
} > "$out/memoed-cloudflare-real-ip.conf"
echo "wrote $out/memoed-cloudflare-ips.geo and $out/memoed-cloudflare-real-ip.conf ($(printf '%s\n' $ranges | wc -l | tr -d ' ') ranges)"
