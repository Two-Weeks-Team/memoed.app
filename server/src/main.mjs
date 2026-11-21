import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

import { createDemoFirebasePorts } from './auth.mjs';
import { createAuthority } from './authority.mjs';

const path = '/v0/authority';
const maxBodyBytes = 65_536;
const operations = new Set([
  'register_scope', 'snapshot', 'acquire_lease', 'claim_measurement',
  'reserve', 'claim_dispatch', 'release', 'revoke',
]);
const publicErrors = new Map([
  ['authentication_required', 401], ['route_not_found', 404], ['method_not_allowed', 405],
  ['invalid_content_type', 415], ['body_too_large', 413],
  ['invalid_request', 400], ['invalid_outcome', 400], ['invalid_capture_manifest', 400],
  ['outcome_conflict', 409], ['capture_grant_conflict', 409], ['authority_denied', 403], ['policy_denied', 403],
  ['stale_authority', 409], ['stale_lease', 409], ['expired', 409],
  ['lease_conflict', 409], ['request_conflict', 409], ['scope_conflict', 409],
  ['idempotency_conflict', 409], ['step_conflict', 409], ['step_not_ready', 409],
  ['budget_exhausted', 409], ['binding_mismatch', 409], ['capture_binding_mismatch', 409],
  ['claim_closed', 409], ['measurement_required', 409], ['unresolved_run', 409],
  ['explicit_request_required', 403],
]);

function rejected(code) {
  return Object.assign(new Error(code), { code });
}

function reply(response, statusCode, body) {
  const json = JSON.stringify(body);
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'connection': 'close',
    ...(statusCode === 405 ? { allow: 'POST' } : {}),
  });
  response.end(json);
}

async function parseCommand(request) {
  const type = request.headers['content-type'] ?? '';
  if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(type)) throw rejected('invalid_content_type');
  if (Number(request.headers['content-length'] ?? 0) > maxBodyBytes) throw rejected('body_too_large');

  const chunks = [];
  let bytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > maxBodyBytes) throw rejected('body_too_large');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks, bytes);
  let command;
  try {
    command = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw rejected('invalid_request');
  }
  if (!command || !operations.has(command.operation) || Object.hasOwn(command, 'ownerId')) {
    throw rejected('invalid_request');
  }
  return { command, bodySha256: createHash('sha256').update(body).digest('hex') };
}

export function createAuthorityHttpServer({ authority, authenticate }) {
  if (typeof authority?.execute !== 'function' || typeof authenticate !== 'function') {
    throw new TypeError('invalid_authority_service');
  }
  // These timeouts limit HTTP header and body receipt.
  const server = createServer({
    requestTimeout: 15_000, headersTimeout: 5_000, connectionsCheckingInterval: 1_000, maxHeaderSize: 16_384,
  },
    async (request, response) => {
      try {
        if (request.url !== path) throw rejected('route_not_found');
        if (request.method !== 'POST') throw rejected('method_not_allowed');
        const { command, bodySha256 } = await parseCommand(request);
        const actor = await authenticate({
          authorization: request.headers.authorization,
          appCheckToken: request.headers['x-firebase-appcheck'],
          proof: request.headers['x-memoed-requester-proof'],
          bodySha256,
        });
        const result = await authority.execute(actor, command);
        reply(response, 200, { result });
      } catch (error) {
        if (response.destroyed) return;
        const statusCode = publicErrors.get(error?.code) ?? 500;
        reply(response, statusCode, { error: statusCode === 500 ? 'internal_error' : error.code });
      }
    });
  let starting;
  let closing;
  return {
    async listen(port = 0) {
      if (closing || starting || server.listening) throw new Error('invalid_authority_server_state');
      if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new TypeError('invalid_authority_port');
      starting = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port }, () => {
          server.off('error', reject);
          resolve('http://127.0.0.1:' + server.address().port);
        });
      });
      try { return await starting; }
      finally { starting = undefined; }
    },
    close() {
      return closing ??= (async () => {
        await starting?.catch(() => {});
        if (!server.listening) return;
        await new Promise((resolve, reject) => {
          server.close((error) => error ? reject(error) : resolve());
        });
      })();
    },
  };
}

export async function createDemoAuthorityService({ policies, clock = Date.now, ...firebase }) {
  const ports = await createDemoFirebasePorts({ ...firebase, clock });
  try {
    const authority = createAuthority({ store: ports.store, policies, clock });
    const http = createAuthorityHttpServer({ authority, authenticate: ports.authenticate });
    let closing;
    return {
      listen: http.listen,
      close() {
        return closing ??= http.close().finally(() => ports.close());
      },
    };
  } catch (error) {
    await ports.close();
    throw error;
  }
}
