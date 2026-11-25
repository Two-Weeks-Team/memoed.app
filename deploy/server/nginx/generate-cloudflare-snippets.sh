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
# Each entry must be a CIDR range no broader than /8 (IPv4) or /16 (IPv6), so a bad list
# cannot open the origin allowlist or real-IP trust to large parts of the internet.
for range in $ranges; do
  prefix=${range##*/}
  case "$range" in
    *:*) printf '%s\n' "$range" | grep -Eq '^[0-9A-Fa-f:]+/[0-9]{1,3}$' && [ "$prefix" -ge 16 ] && [ "$prefix" -le 128 ] ;;
    *) printf '%s\n' "$range" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}/[0-9]{1,2}$' && [ "$prefix" -ge 8 ] && [ "$prefix" -le 32 ] ;;
  esac || { echo "not an allowed CIDR range: $range" >&2; exit 1; }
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
