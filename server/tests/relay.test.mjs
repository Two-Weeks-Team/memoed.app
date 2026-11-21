import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createProvisioning, registrationProofBytes } from '../src/provisioning.mjs';
import { createAuthority } from '../src/authority.mjs';
import { createCapabilityRelay } from '../src/relay.mjs';
import { verifyServerCapability } from '../authority/capability-wire.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';

import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
const projectId = process.env.GCLOUD_PROJECT;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);

const digest = (text) => createHash('sha256').update(text).digest('hex');
const scopeDigest = digest('scope');
const policyDigest = digest('policy');
const payloadSha256 = digest('synthetic payload');
const cloudPolicy = {
  id: 'plan-capability', digest: policyDigest, workflow: 'text_goal', task: 'plan',
  attempts: 1, cloudAttempts: 1, countTokens: true,
  relay: { surface: 'firebase_web', sdkVersion: '13.3.0', transportId: 'chrome-document-companion-v1', requestedMode: 'only_in_cloud',
      modelProfileId: 'synthetic-text-profile', modelConfigDigest: 'synthetic-minimal-v1', modelProfileSha256: digest('fixture-model-profile') },
};

async function withinWorkspace(run, { policy = cloudPolicy, pttAudio, longEffectId = false } = {}) {
  function orderFields(value) {
    if (Array.isArray(value)) return value.map(orderFields);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, orderFields(value[key])]));
    }
    return value;
  }
  const mediaBinding = pttAudio ? { mediaSha256: digest(JSON.stringify(orderFields(pttAudio))) } : {};
  const workspaceId = randomUUID();
  const ownerId = 'owner-' + workspaceId;
  const apps = ['issuer', 'receiver'].map((suffix) => initializeApp({ projectId }, workspaceId + suffix));
  const dbs = apps.map((app) => getFirestore(app));
  let nowMs = 1_000;
  const clock = () => nowMs;
  const [admin, receiver] = dbs.map((db) => createAuthority({
    store: createFirestoreAuthorityStore(db), clock, policies: [policy],
  }));
  const signerA = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const signerB = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const keyA = 'key-a-' + workspaceId;
  const keyB = 'key-b-' + workspaceId;
  const keys = new Map([
    [keyA, signerA.publicKey],
    [keyB, signerB.publicKey],
  ]);
  const first = createCapabilityRelay({ authority: admin, signer: { keyId: keyA, privateKey: signerA.privateKey }, keys, clock });
  const second = createCapabilityRelay({ authority: receiver, signer: { keyId: keyB, privateKey: signerB.privateKey }, keys, clock });
  const requester = { ownerId, workspaceId, role: 'requester', requesterSessionId: 'requester-session-a', generation: 1 };
  const companion = { ownerId, workspaceId, role: 'companion', companionSessionId: 'companion-session-a', generation: 1 };
  const pair = {
    workspaceId, ...requester, origin: 'chrome-extension://' + 'a'.repeat(32), context: 'chrome_extension',
    companionSessionId: companion.companionSessionId, companionOrigin: 'https://companion.memoed.test', companionGeneration: 1,
  };
  const execute = (op) => admin.execute(requester, { workspaceId, ...op });
  const scopeId = 'test-scope';
  const runId = longEffectId ? 'r'.repeat(128) : 'test-run';
  const requestKey = 'new-request';
  const deadlineMs = 60_000;
  try {
    const enrollment = createProvisioning({
      store: createFirestoreAuthorityStore(dbs[0]), clock,
      verifyConfirmation({ ownerId: presentedOwner, fingerprint, confirmation }) {
        return presentedOwner === ownerId && confirmation === 'confirmation:' + fingerprint;
      },
    });
    const p256 = { name: 'ECDSA', namedCurve: 'P-256' };
    const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
    const base64 = (bytes) => Buffer.from(bytes).toString('base64url');
    const [requesterKey, companionKey] = await Promise.all([
      crypto.subtle.generateKey(p256, true, ['sign', 'verify']),
      crypto.subtle.generateKey(p256, true, ['sign', 'verify']),
    ]);
    const { requesterSessionId, origin, context, companionOrigin, companionSessionId } = pair;
    const intent = await enrollment.begin(requester, {
      workspaceId, requesterSessionId, origin, context, companionOrigin, companionSessionId,
      requesterPublicKey: base64(await crypto.subtle.exportKey('spki', requesterKey.publicKey)),
      companionPublicKey: base64(await crypto.subtle.exportKey('spki', companionKey.publicKey)),
    });
    const requesterSignature = base64(await crypto.subtle.sign(algorithm, requesterKey.privateKey, registrationProofBytes(intent, 'requester')));
    const companionSignature = base64(await crypto.subtle.sign(algorithm, companionKey.privateKey, registrationProofBytes(intent, 'companion')));
    const registration = await enrollment.confirm(requester, { workspaceId, intentId: intent.intentId, challenge: intent.challenge,
      requesterSignature, companionSignature, confirmation: 'confirmation:' + intent.fingerprint });
    requester.requesterId = registration.requesterId;
    await admin.allowRelaySigner(keyA);
    await admin.allowRelaySigner(keyB);
    const scope = await execute({ operation: 'register_scope', scopeId, scopeDigest, sourceRevision: 1, sourceVersions: [],
      cloudAi: true, sync: false, share: false, policyIds: [policy.id], ...(pttAudio ? { pttAudio } : {}) });
    const lease = await execute({ operation: 'acquire_lease', scopeId, runId, requestKey,
      goalId: 'test-goal', deadlineMs, workflow: policy.workflow });
    const binding = {
      workspaceId, scopeId, requestKey, requesterId: requester.requesterId, runId, effectId: longEffectId ? runId + ':' + '9'.repeat(20) : runId + ':2',
      stepIndex: 0, leaseGeneration: lease.generation, scopeDigest, epoch: scope.epoch,
      sourceRevision: scope.sourceRevision, serverSequence: scope.serverSequence, payloadSha256, policyDigest, deadlineMs,
    };
    const measurement = {
      workspaceId, operation: 'claim_measurement', policyId: policy.id, idempotencyKey: 'measure-2', binding,
      effectSha256: digest('effect:measure'), sourceVersions: [], ...mediaBinding,
    };
    async function invokeAfterMeasurement() {
      const capability = await first.issue(requester, measurement);
      assert.equal(capability.authorizationId, measurement.binding.effectId);
      assert.deepEqual(await first.consume(companion, workspaceId, capability), { dispatch: true, observedAtMs: nowMs, nonce: capability.nonce });
      await admin.confirmMeasurement(requester, { ...measurement, scopeId, observedAtMs: nowMs });
      const reserve = await execute({
        operation: 'reserve', idempotencyKey: 'reserve-3', coreReservationId: runId + ':3', attempts: 1, cloudAttempts: 1,
        permitExpiresAtMs: 20_000, policyId: policy.id, binding: { ...binding, effectId: runId + ':3' }, sourceVersions: [], ...mediaBinding,
      });
      return {
        workspaceId, operation: 'claim_dispatch', scopeId, runId, reservationId: reserve.reservationId,
        receiptId: reserve.receiptId, effectId: runId + ':4', effectSha256: digest('effect:invoke'),
        payloadSha256, policyDigest, idempotencyKey: 'invoke-4', ...mediaBinding,
      };
    }
    await run({ first, second, requester, companion, pair, measurement, workspaceId, invokeAfterMeasurement, admin, keyA, keyB,
      revokeScope: () => execute({ operation: 'revoke', scopeId, idempotencyKey: 'revoke' }),
      setTime(time) { nowMs = time; },
    });
  } finally {
    await Promise.all(dbs.map((db) => db.terminate()));
    await Promise.all(apps.map(deleteApp));
  }
}

test('a measurement is unreserved and an authenticated companion consumes its nonce at most once', async () => {
  await withinWorkspace(async ({ first, second, requester, companion, measurement, workspaceId }) => {
    const capability = await first.issue(requester, measurement);
    assert.equal(capability.reservationId, 'unreserved');
    assert.equal(capability.requesterSessionId, requester.requesterSessionId);
    assert.equal(capability.companionSessionId, companion.companionSessionId);
    assert.equal(await second.consume({ ...companion, companionSessionId: 'wrong' }, workspaceId, capability), false);
    const consumed = await Promise.all([
      first.consume(companion, workspaceId, capability),
      second.consume(companion, workspaceId, capability),
    ]);
    assert.deepEqual(consumed.filter(Boolean), [{ dispatch: true, observedAtMs: capability.issuedAtMs, nonce: capability.nonce }]);
    assert.equal(await first.consume(companion, workspaceId, capability), false);
    assert.equal(await first.issue(requester, measurement), null);
  });
});

test('the server clamps a signed invocation to its permit and checks revocation at consumption', async () => {
  await withinWorkspace(async ({ first, requester, companion, workspaceId, invokeAfterMeasurement, revokeScope, admin }) => {
    const invoke = await invokeAfterMeasurement();
    await assert.rejects(admin.execute(requester, invoke), { code: 'policy_denied' });
    const capability = await first.issue(requester, invoke);
    assert.equal(capability.reservationId, invoke.reservationId);
    assert.equal(capability.expiresAtMs, 20_000);
    await revokeScope();
    assert.equal(await first.consume(companion, workspaceId, capability), false);
  });
});

test('a revoked signer is denied by an independent authority instance and an already issued effect stays claimed', async () => {
  await withinWorkspace(async ({ first, second, requester, companion, measurement, workspaceId, admin }) => {
    const capability = await first.issue(requester, measurement);
    await admin.revokeRelaySigner(capability.keyId);
    assert.equal(await second.consume(companion, workspaceId, capability), false);
    assert.equal(await second.issue(requester, measurement), null);
    assert.deepEqual(await admin.activeRelaySigners([capability.keyId]), []);
  });
});

test('the next signing key works for a fresh effect and expiry is exclusive', async () => {
  await withinWorkspace(async ({ first, second, requester, companion, measurement, workspaceId, admin, keyA, keyB, setTime }) => {
    await admin.revokeRelaySigner(keyA);
    await assert.rejects(first.issue(requester, measurement), { code: 'authority_denied' });
    const capability = await second.issue(requester, measurement);
    assert.equal(capability.keyId, keyB);
    setTime(capability.expiresAtMs);
    assert.equal(await second.consume(companion, workspaceId, capability), false);
  });
});

test('stale provisioning is rejected ahead of the first attempt to claim the authorized effect', async () => {
  await withinWorkspace(async ({ first, requester, companion, measurement, workspaceId, admin }) => {
    const capability = await first.issue(requester, measurement);
    await admin.revokeRelayPair(requester);
    assert.equal(await first.consume(companion, workspaceId, capability), false);
    await assert.rejects(first.issue(requester, measurement), { code: 'authority_denied' });
  });
});

test('a signed PTT dispatch carries only the admitted audio manifest digest', async () => {
  const pttAudio = {
    contextRef: 'ptt', clockDomain: 'monotonic', acquisitionStartMs: 0, acquisitionEndMs: 30_000, frames: [],
    audioSegments: [{ id: 'ptt-audio', sha256: digest('synthetic audio'), mimeType: 'audio/wav',
      startMs: 0, endMs: 30_000, serializedBytes: 200 }],
  };
  const policy = { ...cloudPolicy, workflow: 'ptt_goal', task: 'ptt_asr' };
  await withinWorkspace(async ({ first, requester, measurement, invokeAfterMeasurement }) => {
    const invoke = await invokeAfterMeasurement();
    assert.equal(invoke.mediaSha256, measurement.mediaSha256);
    await assert.rejects(first.issue(requester, { ...invoke, capture: { mediaSha256: digest('different metadata') } }),
      { code: 'invalid_request' });
    const capability = await first.issue(requester, invoke);
    assert.equal(capability.mediaSha256, measurement.mediaSha256);
  }, { policy, pttAudio, longEffectId: true });
});

test('the public signing vector matches the server wire format', async () => {
  const vector = JSON.parse(readFileSync(new URL('../authority/tests/capability-vectors.json', import.meta.url), 'utf8'));
  assert.equal(vector.algorithm, 'ES256');
  const key = await crypto.subtle.importKey('spki', Buffer.from(vector.publicKeySpki, 'base64url'),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const keys = new Map([[vector.capability.keyId, key]]);
  for (const entry of vector.verificationCases) {
    assert.equal(await verifyServerCapability(vector.capability, keys, entry.subject, entry.nowMs), entry.expected, entry.name);
  }
});
