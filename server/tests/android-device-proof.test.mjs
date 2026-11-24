import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { createAuthority, workspacePaths } from '../src/authority.mjs';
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

test('Android voice authority binds a current device, policy, original audio and exact deadline', async () => {
  const store = memoryStore();
  const { ownerId, workspaceId, sessionId: requesterSessionId } = scope;
  const actor = { ownerId, workspaceId, requesterSessionId, requesterId: 'voice-principal', generation: 1,
    role, explicitRequest: true };
  const devicePath = workspacePaths(ownerId, workspaceId)('androidDeviceSessions', requesterSessionId);
  const device = { requesterId: actor.requesterId, generation: 1, revoked: false };
  store.records.set(devicePath, device);
  const runId = 'voice-run';
  const policies = ['ptt_asr', 'plan', 'explain'].map((task, index) => ({ id: 'android-' + task, task,
    digest: String(index + 1).repeat(64), workflow: 'ptt_goal', attempts: 1, cloudAttempts: 1,
    countTokens: true, androidQuestion: true }));
  let now = 1_000;
  const authority = createAuthority({ store, policies, clock: () => now });
  const pttAudio = { acquisitionEndMs: 5_000, acquisitionStartMs: 1_000,
    audioSegments: [{ endMs: 5_000, id: 'voice', mimeType: 'audio/wav', serializedBytes: 8_000,
      sha256: 'a'.repeat(64), startMs: 1_000 }], clockDomain: 'demo', contextRef: 'audio-context', frames: [] };
  const pttAudioSha256 = createHash('sha256').update(JSON.stringify(pttAudio)).digest('hex');
  const opening = { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
    scopeDigest: 'd'.repeat(64), deadlineMs: 46_000, pttAudioSha256, policyIds: policies.map(({ id }) => id) };
  const registration = { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest: opening.scopeDigest,
    sourceRevision: 1, sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds: opening.policyIds, pttAudio };

  await assert.rejects(authority.execute(actor, registration), { code: 'authority_denied' });
  await assert.rejects(authority.execute({ ownerId, requesterId: actor.requesterId, explicitRequest: true }, registration),
    { code: 'authority_denied' });
  const approved = await authority.approveAndroidQuestionScope(actor, opening, (binding) =>
    binding.requesterSessionId === requesterSessionId && binding.pttAudioSha256 === pttAudioSha256
    && binding.policyDigests.length === 3);
  assert.deepEqual(approved, { verified: true, runId, scopeDigest: opening.scopeDigest });
  const unrelated = { ...pttAudio, contextRef: 'other-local-original' };
  await assert.rejects(authority.execute(actor, { ...registration, pttAudio: unrelated }), { code: 'authority_denied' });
  assert.equal((await authority.execute(actor, registration)).leaseGeneration, 0);

  const lease = { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
    requestKey: runId, workflow: 'ptt_goal', deadlineMs: opening.deadlineMs };
  await assert.rejects(authority.execute(actor, { ...lease, deadlineMs: opening.deadlineMs + 1 }), { code: 'authority_denied' });
  const currentLease = await authority.execute(actor, lease);
  assert.equal(currentLease.runId, runId);
  const snapshot = { operation: 'snapshot', workspaceId, scopeId: runId, runId };
  const current = await authority.execute(actor, snapshot);
  assert.equal(current.cloudAi, true);

  const effectId = 'voice-measure';
  const effectSha256 = 'b'.repeat(64);
  const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId,
    effectId, stepIndex: 0, leaseGeneration: currentLease.generation, epoch: current.epoch,
    sourceRevision: current.sourceRevision, serverSequence: current.serverSequence, deadlineMs: opening.deadlineMs,
    scopeDigest: opening.scopeDigest, policyDigest: policies[0].digest, payloadSha256: 'c'.repeat(64) };
  const claim = { operation: 'claim_measurement', workspaceId, scopeId: runId, runId, idempotencyKey: 'measure-once',
    binding, policyId: policies[0].id, effectSha256, sourceVersions: [], mediaSha256: pttAudioSha256 };
  const admitted = await authority.execute(actor, claim);
  assert.equal(admitted.dispatch, true);
  assert.equal((await authority.execute(actor, claim)).dispatch, false);

  const outcome = { operation: 'question_verify_measurement', workspaceId, scopeId: runId, runId,
    scopeDigest: opening.scopeDigest, effectId, effectSha256, receiptSha256: 'e'.repeat(64) };
  await assert.rejects(authority.verifyAndroidQuestionOutcome(actor, outcome, () => null), { code: 'question_observation_unverified' });
  const verified = await authority.verifyAndroidQuestionOutcome(actor, outcome, (observed) => ({
    evidenceId: 'synthetic-model-measurement', bindingSha256: observed.bindingSha256,
    kind: observed.kind, observedAtMs: now,
  }));
  assert.deepEqual(verified, { verified: true, runId, scopeDigest: opening.scopeDigest, effectId });
  assert.equal((await authority.execute(actor, claim)).status, 'confirmed');
  await assert.rejects(authority.verifyAndroidQuestionOutcome(actor, { ...outcome, receiptSha256: 'f'.repeat(64) }, () => null),
    { code: 'outcome_conflict' });

  const reservationId = 'voice-reservation';
  const permit = await authority.execute(actor, { operation: 'reserve', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'reserve-once', coreReservationId: reservationId, binding: { ...binding, effectId: reservationId },
    policyId: policies[0].id, attempts: 1, cloudAttempts: 1, permitExpiresAtMs: 20_000,
    sourceVersions: [], mediaSha256: pttAudioSha256 });
  const invocation = { workspaceId, scopeId: runId, runId, effectId: 'voice-asr', effectSha256: '4'.repeat(64),
    reservationId, receiptId: permit.receiptId };
  const authorized = await authority.execute(actor, { ...invocation, operation: 'claim_dispatch', idempotencyKey: 'invoke-once',
    payloadSha256: binding.payloadSha256, policyDigest: binding.policyDigest, mediaSha256: pttAudioSha256 });
  assert.equal(authorized.dispatch, true);
  const query = { operation: 'register_ptt_query', workspaceId, scopeId: runId, runId, leaseGeneration: currentLease.generation,
    serverSequence: current.serverSequence, priorQueryDigest: null, queryDigest: '5'.repeat(64) };
  await assert.rejects(authority.execute(actor, query), { code: 'step_not_ready' });
  const asr = { ...outcome, operation: 'question_verify_invocation', effectId: invocation.effectId, effectSha256: invocation.effectSha256 };
  const observedAsr = (observed) => ({ evidenceId: 'synthetic-model-asr', bindingSha256: observed.bindingSha256,
    kind: observed.kind, observedAtMs: now, observedCloud: 1 });
  await assert.rejects(authority.verifyAndroidQuestionOutcome(actor, asr, (observed) => {
    store.records.set(devicePath, { ...device, revoked: true });
    return observedAsr(observed);
  }), { code: 'authority_denied' });
  store.records.set(devicePath, device);
  await assert.rejects(authority.verifyAndroidQuestionOutcome(actor, asr, (observed) => ({ ...observedAsr(observed),
    evidenceId: 'synthetic-model-measurement' })), { code: 'question_observation_unverified' });
  assert.equal((await authority.verifyAndroidQuestionOutcome(actor, asr, observedAsr)).verified, true);
  assert.equal((await authority.execute(actor, query)).queryDigest, query.queryDigest);
  store.records.set(devicePath, { ...device, revoked: true });
  await assert.rejects(authority.execute(actor, snapshot), { code: 'authority_denied' });
  store.records.set(devicePath, device);
  now = opening.deadlineMs;
  await assert.rejects(authority.execute(actor, snapshot), { code: 'expired' });

  const read = { ...snapshot, operation: 'completed_question_snapshot', scopeDigest: opening.scopeDigest };
  await assert.rejects(authority.execute(actor, read), { code: 'authority_denied' });
  const runPath = workspacePaths(ownerId, workspaceId)('runs', runId);
  store.records.set(runPath, { ...store.records.get(runPath), complete: true });
  const restored = await authority.execute(actor, read);
  assert.equal(restored.cloudAi, true);
  assert.equal(restored.observedAtMs, now);
  assert.equal(restored.leaseGeneration, currentLease.generation);
  await assert.rejects(authority.execute(actor, claim), { code: 'expired' });
  await assert.rejects(authority.execute(actor, { ...read, scopeDigest: '2'.repeat(64) }), { code: 'authority_denied' });
  store.records.set(devicePath, { ...device, revoked: true });
  await assert.rejects(authority.execute(actor, read), { code: 'authority_denied' });
  store.records.set(devicePath, device);
  now = 1_000 + 86_400_000;
  assert.equal((await authority.execute(actor, read)).deleted, true);
});
