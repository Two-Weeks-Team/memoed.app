// HTTP boundary check for the authority service. It never sends credentials
// and every request is rejected before Firebase is consulted.
//   --probe <origin>  check a running service (compose healthcheck, post-deploy)
//   --self            start the real HTTP layer with fail-closed ports, then probe it
import { existsSync } from 'node:fs';

const checks = [
  ['GET', '/v0/authority', undefined, undefined, 405, 'method_not_allowed'],
  ['POST', '/v0/authority', 'text/plain', 'x', 415, 'invalid_content_type'],
  ['POST', '/v0/authority', 'application/json', '{"operation":"snapshot"}', 401, 'authentication_required'],
  ['GET', '/healthz', undefined, undefined, 404, 'route_not_found'],
];

async function probe(origin) {
  const failures = [];
  for (const [method, path, type, body, status, error] of checks) {
    const response = await fetch(origin + path, {
      method, body, headers: type ? { 'content-type': type } : {}, signal: AbortSignal.timeout(3_000),
    });
    const payload = await response.json().catch(() => null);
    const ok = response.status === status && payload?.error === error;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${method} ${path} -> ${response.status} ${JSON.stringify(payload)}`);
    if (!ok) failures.push(path);
  }
  return failures.length === 0;
}

async function self() {
  const candidates = [new URL('../src/main.mjs', import.meta.url), new URL('../../server/src/main.mjs', import.meta.url)];
  const main = candidates.find((url) => existsSync(url));
  const { createAuthorityHttpServer } = await import(main);
  const deny = (code) => () => { throw Object.assign(new Error(code), { code }); };
  const server = createAuthorityHttpServer({
    authority: { execute: deny('authority_denied') },
    authenticate: deny('authentication_required'),
    authenticateOwner: deny('authentication_required'),
  });
  const origin = await server.listen(Number(process.env.MEMOED_AUTHORITY_PORT ?? 0));
  console.log('self-test listening on ' + origin);
  try { return await probe(origin); }
  finally { await server.close(); }
}

const [mode, origin] = process.argv.slice(2);
let passed;
try {
  passed = mode === '--self' ? await self() : mode === '--probe' && origin ? await probe(origin) : undefined;
} catch (error) {
  console.error('FAIL ' + (error?.cause?.code ?? error?.message ?? error));
  passed = false;
}
if (passed === undefined) {
  console.error('usage: transport-smoke.mjs --self | --probe http://127.0.0.1:<port>');
  process.exit(2);
}
process.exit(passed ? 0 : 1);
