import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createSameOriginDispatchAuthorizer } from '../src/authority-client.ts';

const origin = 'https://companion.memoed.test';
const capability = { workspaceId: 'synthetic-workspace', nonce: 'synthetic-nonce', issuedAtMs: 100 };
const tokens = { idToken: 'synthetic.IdToken', appCheckToken: 'synthetic.AppCheck', deviceProof: 'synthetic-Proof' };
const allowed = { dispatch: true, observedAtMs: 110, nonce: capability.nonce };

test('authorization posts only the signed capability with a proof of the exact body to the same-origin endpoint', async () => {
  let digest;
  const authorize = createSameOriginDispatchAuthorizer({
    origin,
    async getCredentials({ bodySha256 }) { digest = bodySha256; return tokens; },
    async fetcher(url, init) {
      assert.equal(url, origin + '/v0/authority');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(init.mode, 'same-origin');
      assert.equal(init.credentials, 'omit');
      assert.deepEqual(JSON.parse(init.body), {
        operation: 'consume_capability', workspaceId: capability.workspaceId, capability,
      });
      assert.equal(digest, createHash('sha256').update(init.body).digest('hex'));
      const headers = new Headers(init.headers);
      assert.equal(headers.get('authorization'), 'Bearer ' + tokens.idToken);
      assert.equal(headers.get('x-firebase-appcheck'), tokens.appCheckToken);
      assert.equal(headers.get('x-memoed-requester-proof'), tokens.deviceProof);
      return Response.json({ result: allowed });
    },
  });
  assert.deepEqual(await authorize({ capability, effect: { request: { prompt: 'never transmitted by the authority client' } } }), allowed);
});

test('unavailable, too early or differently bound approvals fail closed', async () => {
  for (const fetcher of [
    async () => { throw new Error('synthetic DNS failure'); },
    async () => Response.json({ result: allowed }, { status: 403 }),
    async () => Response.json({ result: { ...allowed, nonce: 'another-effect' } }),
    async () => Response.json({ result: { ...allowed, observedAtMs: 99 } }),
    async () => new Response('unexpected'),
  ]) {
    const authorize = createSameOriginDispatchAuthorizer({ origin, getCredentials: async () => tokens, fetcher });
    assert.deepEqual(await authorize({ capability }), { dispatch: false });
  }
});

test('endpoint origin cannot carry an insecure scheme, credentials, a path or a query', () => {
  for (const value of [
    'http://companion.memoed.test', 'https://user@companion.memoed.test', origin + '/api', origin + '?q=1',
  ]) {
    assert.throws(() => createSameOriginDispatchAuthorizer({
      origin: value, getCredentials: async () => { assert.fail('must not request credentials'); }, fetcher: fetch,
    }), /INVALID_COMPANION_AUTHORITY_ORIGIN/);
  }
});

test('absent proof causes zero HTTP requests', async () => {
  const authorize = createSameOriginDispatchAuthorizer({
    origin,
    getCredentials: async () => ({ ...tokens, deviceProof: '' }),
    fetcher: async () => { assert.fail('must not send without a proof'); },
  });
  assert.deepEqual(await authorize({ capability }), { dispatch: false });
});
