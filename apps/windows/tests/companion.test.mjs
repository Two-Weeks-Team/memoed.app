import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { proofBytes } from '../../../server/src/device-proof.mjs';
import { decode, mailboxKey, open, seal } from '../companion/mailbox-crypto.mjs';
import { authority } from '../companion/transport.mjs';

const vector = JSON.parse(readFileSync(new URL('mailbox-vector.json', import.meta.url), 'utf8'));
const key = await mailboxKey(vector.key);

test('Chrome Web Crypto opens the independent AES-GCM fixture', async () => {
  assert.deepEqual(await open(key, vector.capability, 'request', vector.envelope), vector.message);
});

test('Chrome rejects cross-direction and cross-lease message substitution', async () => {
  await assert.rejects(open(key, vector.capability, 'result', vector.envelope));
  await assert.rejects(open(key, { ...vector.capability, runId: 'other-run' }, 'request', vector.envelope));
});

test('Crypto envelope rejects extra key fields and oversized bytes', async () => {
  await assert.rejects(open(key, vector.capability, 'request', { ...vector.envelope, key: vector.key }));
  await assert.rejects(seal(key, vector.capability, 'request', { text: 'x'.repeat(44 * 1024) }));
  assert.throws(() => decode('Zg==', 1, 1));
});

test('Chrome uses the M1-03 device proof and sends credentials only in headers', async () => {
  const p256 = { name: 'ECDSA', namedCurve: 'P-256' };
  const keys = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
  const proofChallenge = { nonce: 'synthetic-challenge', generation: 1, keyId: 'synthetic-key', issuedAtMs: 10, expiresAtMs: 20 };
  const subject = vector.capability;
  const relay = authority({ origin: subject.companionOrigin, subject, signingKey: keys.privateKey,
    tokens: async () => ({ auth: 'auth-canary', appCheck: 'app-canary' }),
    async fetcher(url, init) {
      assert.equal(url.href, 'https://chrome.memoed.test/v0/authority');
      assert.equal(init.headers.authorization, 'Bearer auth-canary');
      assert.equal(init.headers['x-firebase-appcheck'], 'app-canary');
      assert.equal(init.redirect, 'error');
      assert.doesNotMatch(init.body, /auth-canary|app-canary/u);
      const command = JSON.parse(init.body);
      if (command.operation === 'issue_device_challenge') {
        assert.deepEqual(command, { operation: 'issue_device_challenge', workspaceId: subject.workspaceId,
          sessionId: subject.companionSessionId, role: 'companion' });
        return Response.json({ result: proofChallenge });
      }
      assert.deepEqual(command, { operation: 'mailbox_peek', workspaceId: subject.workspaceId });
      const { signature, ...proof } = JSON.parse(Buffer.from(init.headers['x-memoed-requester-proof'], 'base64url').toString());
      assert.deepEqual(proof, { ...proofChallenge, ownerId: subject.ownerId, workspaceId: subject.workspaceId, role: 'companion',
        sessionId: subject.companionSessionId, bodySha256: createHash('sha256').update(init.body).digest('hex'), explicitRequest: false });
      assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.publicKey,
        Buffer.from(signature, 'base64url'), proofBytes(proof)), true);
      return Response.json({ result: { state: 'closed' } });
    },
  });
  assert.deepEqual(await relay.execute({ operation: 'mailbox_peek' }), { state: 'closed' });
});

if (process.env.MEMOED_DOTNET_BOX) {
  test('Chrome opens a result produced by the .NET executable', async () => {
    const box = JSON.parse(readFileSync(process.env.MEMOED_DOTNET_BOX, 'utf8'));
    assert.deepEqual(await open(key, vector.capability, 'result', box), vector.message);
  });
}
