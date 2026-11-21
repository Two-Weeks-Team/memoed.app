import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createAuthority } from '../src/authority.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';
import { createPairProofStore, proofBytes } from '../src/device-proof.mjs';
import { createProvisioning, registrationProofBytes } from '../src/provisioning.mjs';

import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
const projectId = process.env.GCLOUD_PROJECT;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);

const p256 = { name: 'ECDSA', namedCurve: 'P-256' };
const ecdsa = { name: 'ECDSA', hash: 'SHA-256' };
const base64 = (bytes) => Buffer.from(bytes).toString('base64url');

async function fixture(run) {
  const workspaceId = randomUUID();
  const owner = { ownerId: 'owner-' + workspaceId };
  const apps = ['a', 'b'].map((name) => initializeApp({ projectId }, workspaceId + name));
  const clients = apps.map((app) => getFirestore(app));
  let now = 1_000;
  const [left, right] = clients.map((db) => createProvisioning({
    store: createFirestoreAuthorityStore(db),
    clock: () => now,
    verifyConfirmation({ ownerId, fingerprint, confirmation }) {
      return ownerId === owner.ownerId && confirmation === 'confirmed:' + fingerprint;
    },
  }));
  const requester = await crypto.subtle.generateKey(p256, true, ['sign', 'verify']);
  const companion = await crypto.subtle.generateKey(p256, true, ['sign', 'verify']);
  const selection = {
    workspaceId, requesterSessionId: 'requester-a-1',
    origin: 'chrome-extension://' + 'a'.repeat(32), context: 'chrome_extension',
    companionOrigin: 'https://companion.memoed.test', companionSessionId: 'companion-a-1',
    requesterPublicKey: base64(await crypto.subtle.exportKey('spki', requester.publicKey)),
    companionPublicKey: base64(await crypto.subtle.exportKey('spki', companion.publicKey)),
  };
  try {
    const intent = await left.begin(owner, selection);
    const requesterSignature = base64(await crypto.subtle.sign(ecdsa, requester.privateKey,
      registrationProofBytes(intent, 'requester')));
    const companionSignature = base64(await crypto.subtle.sign(ecdsa, companion.privateKey,
      registrationProofBytes(intent, 'companion')));
    const response = { workspaceId, intentId: intent.intentId, challenge: intent.challenge,
      requesterSignature, companionSignature, confirmation: 'confirmed:' + intent.fingerprint };
    const proofStores = clients.map((db) => createPairProofStore({ store: createFirestoreAuthorityStore(db), clock: () => now }));
    await run({ owner, left, right, selection, intent, response, requester, companion, proofStores, store: createFirestoreAuthorityStore(clients[0]), advance(clock) { now = clock; } });
  } finally {
    await Promise.all(clients.map((client) => client.terminate()));
    await Promise.all(apps.map(deleteApp));
  }
}

test('two Firebase SDK instances confirm the exact pair at most once', async () => {
  await fixture(async ({ owner, left, right, response, selection }) => {
    const outcomes = await Promise.allSettled([left.confirm(owner, response), right.confirm(owner, response)]);
    const successful = outcomes.filter((result) => result.status === 'fulfilled');
    assert.equal(successful.length, 1);
    const { requesterId, ...binding } = successful[0].value;
    assert.match(requesterId, /^device-[0-9a-f-]{36}$/u);
    assert.deepEqual(binding, {
      requesterSessionId: selection.requesterSessionId, companionSessionId: selection.companionSessionId, generation: 1,
    });
    assert.equal(outcomes.find((result) => result.status === 'rejected').reason.code, 'provisioning_denied');
  });
});

test('the recorded UID, user confirmation and two independent key proofs are all required', async () => {
  await fixture(async ({ owner, left, response }) => {
    await assert.rejects(left.confirm({ ownerId: 'other-owner' }, response), { code: 'provisioning_denied' });
    for (const override of [
      { confirmation: 'fixture-wrong' },
      { companionSignature: response.requesterSignature },
      { challenge: 'fixture-wrong' },
    ]) {
      await assert.rejects(left.confirm(owner, { ...response, ...override }), { code: 'provisioning_denied' });
    }
    assert.equal((await left.confirm(owner, response)).generation, 1);
  });
});

test('valid proofs cannot confirm a pair at the expiry boundary', async () => {
  await fixture(async ({ owner, left, response, intent, advance }) => {
    advance(intent.expiresAtMs);
    await assert.rejects(left.confirm(owner, response), { code: 'provisioning_denied' });
  });
});

test('the enrolled identities prove role and exact command bytes and consume their own challenge transactionally', async () => {
  await fixture(async ({ owner, left, response, selection, requester, companion, proofStores }) => {
    await left.confirm(owner, response);
    const [first, second] = proofStores;
    const scope = { ...owner, workspaceId: selection.workspaceId };
    const bodySha256 = 'a'.repeat(64);
    for (const [role, sessionId, identity, other] of [
      ['requester', selection.requesterSessionId, requester, companion],
      ['companion', selection.companionSessionId, companion, requester],
    ]) {
      const challenge = await first.challenge({ ...scope, role, sessionId });
      const fields = { ...scope, ...challenge, role, sessionId, bodySha256, explicitRequest: role === 'requester' };
      async function signed(key) {
        const signature = base64(await crypto.subtle.sign(ecdsa, key.privateKey, proofBytes(fields)));
        return base64(JSON.stringify({ ...fields, signature }));
      }
      const request = { ...owner, bodySha256, proof: await signed(identity) };
      assert.equal(await second.verify({ ...request, proof: await signed(other) }), null);
      assert.equal(await second.verify({ ...request, bodySha256: 'b'.repeat(64) }), null);
      const outcomes = await Promise.all([first.verify(request), second.verify(request)]);
      assert.equal(outcomes.filter(Boolean).length, 1);
      assert.equal(outcomes.find(Boolean).role, role);
      assert.equal(await second.verify(request), null);
    }
  });
});

test('workspace enrollment never reuses an origin key or a retired requester principal', async () => {
  await fixture(async ({ owner, left, response, selection, requester, companion, store }) => {
    const old = await left.confirm(owner, response);
    const workspaceId = selection.workspaceId;
    const replacement = { ...selection, requesterSessionId: 'different-requester', companionSessionId: 'different-companion',
      origin: 'chrome-extension://' + 'b'.repeat(32) };
    async function enroll(candidate, requesterKeys, companionKeys) {
      const issued = await left.begin(owner, candidate);
      const requesterSignature = base64(await crypto.subtle.sign(ecdsa, requesterKeys.privateKey, registrationProofBytes(issued, 'requester')));
      const companionSignature = base64(await crypto.subtle.sign(ecdsa, companionKeys.privateKey, registrationProofBytes(issued, 'companion')));
      return left.confirm(owner, { workspaceId, intentId: issued.intentId, challenge: issued.challenge,
        requesterSignature, companionSignature, confirmation: 'confirmed:' + issued.fingerprint });
    }

    const authority = createAuthority({ store, policies: [], clock: () => 1000 });
    const oldActor = { ...owner, ...old, role: 'requester', workspaceId };
    const scopeId = 'old-scope';
    await authority.execute(oldActor, { operation: 'register_scope', workspaceId, scopeId, scopeDigest: 'a'.repeat(64),
      sourceRevision: 1, sourceVersions: [], cloudAi: false, sync: false, share: false, policyIds: [] });
    await assert.rejects(enroll(replacement, requester, companion), { code: 'provisioning_denied' });
    await authority.revokeRelayPair(oldActor);
    await assert.rejects(enroll(replacement, requester, companion), { code: 'provisioning_denied' });

    const [newRequester, newCompanion] = await Promise.all([
      crypto.subtle.generateKey(p256, true, ['sign', 'verify']),
      crypto.subtle.generateKey(p256, true, ['sign', 'verify']),
    ]);
    const latest = await enroll({ ...replacement,
      requesterPublicKey: base64(await crypto.subtle.exportKey('spki', newRequester.publicKey)),
      companionPublicKey: base64(await crypto.subtle.exportKey('spki', newCompanion.publicKey)),
    }, newRequester, newCompanion);
    assert.notEqual(latest.requesterId, old.requesterId);
    const snapshot = { operation: 'snapshot', workspaceId, scopeId };
    await assert.rejects(authority.execute(oldActor, snapshot), { code: 'authority_denied' });
    await assert.rejects(authority.execute({ ...owner, ...latest, role: 'requester', workspaceId }, snapshot),
      { code: 'authority_denied' });
  });
});
