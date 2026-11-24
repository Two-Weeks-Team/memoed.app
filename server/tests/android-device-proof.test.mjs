import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { workspacePaths } from '../src/authority.mjs';
import { createPairProofStore, proofBytes } from '../src/device-proof.mjs';
import { createAndroidDeviceEnrollment } from '../src/provisioning.mjs';

const base64 = (bytes) => Buffer.from(bytes).toString('base64url');
const bodySha256 = createHash('sha256').update('{"operation":"snapshot"}').digest('hex');
const scope = { ownerId: 'demo-owner', workspaceId: 'demo-workspace', sessionId: 'android-session' };
const role = 'android_requester';

function memoryStore() {
  const records = new Map();
  return {
    records,
    runTransaction: (decide) => decide({ get: async (path) => records.get(path) ?? null,
      set: (path, value) => records.set(path, structuredClone(value)) }),
  };
}

const keyPair = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const keySpki = async (identity) => base64(await crypto.subtle.exportKey('spki', identity.publicKey));

test('Android enrollment requires device approval bound to the owner, app and exact public key', async () => {
  const key = await keySpki(await keyPair());
  const store = memoryStore();
  const input = { workspaceId: scope.workspaceId, sessionId: scope.sessionId,
    firebaseAppId: '1:42:android:abcdef', publicKey: key, enrollmentProof: 'synthetic-evidence' };
  let now = 1_000;
  const enroll = createAndroidDeviceEnrollment({ store, clock: () => now,
    verifyEnrollment: ({ ownerId, ...selection }) => ownerId === scope.ownerId
      && JSON.stringify(selection) === JSON.stringify(input)
      ? { evidenceId: 'synthetic-approval', expiresAtMs: 1_001 } : null });
  const owner = { ownerId: scope.ownerId };
  await assert.rejects(enroll({ ownerId: 'other-owner' }, input), { code: 'provisioning_denied' });
  await assert.rejects(enroll(owner, { ...input, firebaseAppId: '1:43:android:abcdef' }),
    { code: 'provisioning_denied' });
  await assert.rejects(enroll(owner, { ...input, publicKey: await keySpki(await keyPair()) }),
    { code: 'provisioning_denied' });
  assert.equal(store.records.size, 0);
  const binding = await enroll(owner, input);
  assert.equal(binding.sessionId, scope.sessionId);
  assert.equal(binding.firebaseAppId, input.firebaseAppId);
  assert.match(binding.requesterId, /^device-[a-f0-9-]{36}$/u);
  await assert.rejects(enroll(owner, input), { code: 'provisioning_denied' });
  const proofStore = createPairProofStore({ store, clock: () => now });
  assert.equal((await proofStore.challenge({ ...scope, role })).generation, 1);

  now += 1;
  const freshStore = memoryStore();
  const expired = createAndroidDeviceEnrollment({ store: freshStore, clock: () => now,
    verifyEnrollment: () => ({ evidenceId: 'synthetic-approval', expiresAtMs: now }) });
  await assert.rejects(expired(owner, input), { code: 'provisioning_denied' });
  assert.equal(freshStore.records.size, 0);
});

test('only a current enrolled Android key can consume an Android challenge', async () => {
  const identity = await keyPair();
  const publicKey = await keySpki(identity);
  const paths = workspacePaths(scope.ownerId, scope.workspaceId);
  const sessionPath = paths('androidDeviceSessions', scope.sessionId);
  const store = memoryStore();
  const { records } = store;
  const proofStore = createPairProofStore({ store, clock: () => 1_000 });

  await assert.rejects(proofStore.challenge({ ...scope, role }), { code: 'invalid_proof_scope' });
  const session = { publicKey, firebaseAppId: '1:42:android:abcdef', requesterId: 'android-principal', generation: 1, revoked: false };
  records.set(sessionPath, session);
  await assert.rejects(proofStore.challenge({ ...scope, role: 'requester' }), { code: 'invalid_proof_scope' });
  await assert.rejects(proofStore.challenge({ ...scope, workspaceId: 'wrong-workspace', role }), { code: 'invalid_proof_scope' });

  async function signed(challenge, overrides = {}) {
    const fields = { ...scope, ...challenge, role, bodySha256, explicitRequest: false, ...overrides };
    const signature = base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
      identity.privateKey, proofBytes(fields)));
    return base64(JSON.stringify({ ...fields, signature }));
  }

  const challenge = await proofStore.challenge({ ...scope, role });
  const request = { ownerId: scope.ownerId, bodySha256, proof: await signed(challenge) };
  assert.equal(await proofStore.verify({ ...request, proof: await signed(challenge, { role: 'requester' }) }), null);
  assert.equal(await proofStore.verify({ ...request, bodySha256: 'b'.repeat(64) }), null);
  assert.deepEqual(await proofStore.verify(request), { role, workspaceId: scope.workspaceId, ownerId: scope.ownerId,
    requesterId: session.requesterId, generation: session.generation, explicitRequest: false,
    firebaseAppId: session.firebaseAppId, requesterSessionId: scope.sessionId });
  assert.equal(await proofStore.verify(request), null);

  const pending = await proofStore.challenge({ ...scope, role });
  records.set(sessionPath, { ...session, revoked: true });
  assert.equal(await proofStore.verify({ ...request, proof: await signed(pending) }), null);
  await assert.rejects(proofStore.challenge({ ...scope, role }), { code: 'invalid_proof_scope' });
});
