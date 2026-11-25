#!/bin/sh
# Refuses (exit 1) when api.memoed.app would be the default server of a listen address that
# other virtual hosts also use. nginx sends a request whose Host matches no server_name, and a
# TLS handshake whose SNI matches none, to the default server of that address: the server marked
# default_server, otherwise the first server read for it. Read order follows the file names in
# sites-enabled, so a vhost named api.memoed.app.conf can sort first and take every unmatched
# request of the host's other sites (on 2026-11-25 they got 400 for 42 s: this vhost demands a
# Cloudflare client certificate). Install it as zz-api.memoed.app.conf and run, before reload:
#   sudo nginx -T 2>/dev/null | sh check-default-server.sh
# Input: the `nginx -T` dump on stdin. Output: one line per shared listen address. Exit 2 when the
# dump has no api.memoed.app server (empty input or a failed nginx -T): the check fails closed.
awk '
function key(listen,   parts) {
  split(listen, parts, " ")
  address = parts[1]
  if (address ~ /^\[/) return address
  if (address ~ /^[0-9]+$/) return "*:" address
  sub(/^0\.0\.0\.0:/, "*:", address)
  return address
}
/^# configuration file / { depth = 0; next }
{
  line = $0
  sub(/#.*/, "", line)
  if (depth == 0 && line ~ /^[ \t]*server[ \t]*\{/) { inserver = 1; servers++; names[servers] = ""; }
  if (inserver && depth == 1 && line ~ /^[ \t]*listen[ \t]/) {
    value = line
    sub(/^[ \t]*listen[ \t]+/, "", value); sub(/;.*/, "", value)
    k = key(value)
    count[k]++
    if (!(k in first)) first[k] = servers
    if (value ~ /default_server/ || value ~ /[ \t]default([ \t]|$)/) marked[k] = servers
    listens[servers] = listens[servers] " " k
  }
  if (inserver && depth == 1 && line ~ /^[ \t]*server_name[ \t]/) {
    value = line
    sub(/^[ \t]*server_name[ \t]+/, "", value); sub(/;.*/, "", value)
    names[servers] = names[servers] " " value
  }
  opened = gsub(/\{/, "{", line); closed = gsub(/\}/, "}", line)
  depth += opened - closed
  if (inserver && depth == 0) inserver = 0
}
END {
  # Fail closed: a dump without this vhost (empty input, nginx -T failed) is not a pass.
  found = 0
  for (i = 1; i <= servers; i++) if (names[i] ~ /(^| )api\.memoed\.app( |$)/) found = 1
  if (!found) { print "api.memoed.app server not found in the nginx -T dump" > "/dev/stderr"; exit 2 }
  status = 0
  for (k in count) {
    chosen = (k in marked) ? marked[k] : first[k]
    owner = names[chosen]
    ours = (owner ~ /(^| )api\.memoed\.app( |$)/)
    if (count[k] > 1) printf "%s default:%s (%d servers)%s\n", k, owner, count[k], ours ? " <- api.memoed.app takes other sites" : ""
    if (count[k] > 1 && ours) status = 1
  }
  exit status
}'
