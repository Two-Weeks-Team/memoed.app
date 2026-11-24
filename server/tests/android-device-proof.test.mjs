import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createPairProofStore, proofBytes } from '../src/device-proof.mjs';
import { createAndroidDeviceEnrollment } from '../src/provisioning.mjs';
import { androidTextPolicies, androidVoicePolicies, asrOnlyVoiceRun, planOnlyRun } from './android-text-fixture.mjs';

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
  // A voice question keeps its scope without originals.
  await assert.rejects(authority.approveAndroidQuestionScope(actor, { ...opening, sourceVersions: [] }, () => true),
    { code: 'invalid_request' });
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
  await assert.rejects(authority.execute(actor, { ...claim, textInputSha256: 'a'.repeat(64) }),
    { code: 'capture_binding_mismatch' });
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

test('Android text authority binds a current device, text policies, input digest and exact deadline without audio', async () => {
  const store = memoryStore();
  const { ownerId, workspaceId, sessionId: requesterSessionId } = scope;
  const actor = { ownerId, workspaceId, requesterSessionId, requesterId: 'text-principal', generation: 1,
    role, explicitRequest: true };
  const paths = workspacePaths(ownerId, workspaceId);
  const devicePath = paths('androidDeviceSessions', requesterSessionId);
  const device = { requesterId: actor.requesterId, generation: 1, revoked: false };
  store.records.set(devicePath, device);
  const android = { attempts: 1, cloudAttempts: 1, countTokens: true, androidQuestion: true };
  const voicePolicies = ['ptt_asr', 'plan', 'explain'].map((task, index) => ({ ...android, id: 'android-' + task, task,
    digest: String(index + 1).repeat(64), workflow: 'ptt_goal' }));
  const textPolicies = ['plan', 'explain'].map((task, index) => ({ ...android, id: 'android-text-' + task, task,
    digest: String(index + 6).repeat(64), workflow: 'text_goal' }));
  const plain = { id: 'plain-plan', task: 'plan', digest: '9'.repeat(64), workflow: 'text_goal', attempts: 1, cloudAttempts: 1 };
  for (const invalid of [{ ...textPolicies[0], task: 'ptt_asr' }, { ...textPolicies[0], attempts: 2 },
    { ...textPolicies[0], workflow: 'prepare' }]) {
    assert.throws(() => createAuthority({ store: memoryStore(), policies: [invalid] }), { code: 'policy_denied' });
  }
  let now = 1_000;
  const authority = createAuthority({ store, policies: [...voicePolicies, ...textPolicies, plain], clock: () => now });
  const runId = 'text-run';
  const textInputSha256 = createHash('sha256').update('Where did I save the synthetic beach note?').digest('hex');
  const original = { sourceId: 'local-beach-note', contentRevision: 1, rowRevision: 1, contentDigest: 'a'.repeat(64),
    tombstoneGeneration: 0, accessEpoch: 1 };
  const opening = { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
    scopeDigest: 'd'.repeat(64), deadlineMs: 46_000, textInputSha256, sourceVersions: [original],
    policyIds: textPolicies.map(({ id }) => id) };
  const approve = (binding) => binding.requesterSessionId === requesterSessionId && binding.workflow === 'text_goal'
    && binding.textInputSha256 === textInputSha256 && binding.pttAudioSha256 === undefined && binding.policyDigests.length === 2
    && JSON.stringify(binding.sourceVersions) === JSON.stringify([original]);

  // Text and voice keep separate policy sets, and a text opening carries no original audio.
  await assert.rejects(authority.approveAndroidQuestionScope(actor, { ...opening,
    policyIds: [textPolicies[0].id, voicePolicies[2].id] }, approve), { code: 'policy_denied' });
  await assert.rejects(authority.approveAndroidQuestionScope(actor, { ...opening,
    policyIds: voicePolicies.map(({ id }) => id) }, approve), { code: 'invalid_request' });
  await assert.rejects(authority.approveAndroidQuestionScope(actor, { ...opening, pttAudioSha256: 'a'.repeat(64) }, approve),
    { code: 'invalid_request' });
  const { textInputSha256: _text, sourceVersions: _voiceSources, ...voiceShaped } = opening;
  await assert.rejects(authority.approveAndroidQuestionScope(actor, { ...voiceShaped, pttAudioSha256: textInputSha256,
    policyIds: [...textPolicies.map(({ id }) => id), voicePolicies[0].id] }, () => true), { code: 'policy_denied' });
  await assert.rejects(authority.approveAndroidQuestionScope(actor, opening, () => false), { code: 'authority_denied' });
  // A typed Cloud AI question needs at least one consented original; without one it has nothing to ground.
  const { sourceVersions: _sources, ...withoutSources } = opening;
  for (const sourceless of [withoutSources, { ...opening, sourceVersions: [] }]) {
    await assert.rejects(authority.approveAndroidQuestionScope(actor, sourceless, () => true), { code: 'invalid_request' });
  }
  assert.deepEqual(await authority.approveAndroidQuestionScope(actor, opening, approve),
    { verified: true, runId, scopeDigest: opening.scopeDigest });
  await assert.rejects(authority.approveAndroidQuestionScope(actor, { ...opening, textInputSha256: 'b'.repeat(64) }, approve),
    { code: 'authority_denied' });
  const edited = { ...original, rowRevision: 2, contentRevision: 2 };
  await assert.rejects(authority.approveAndroidQuestionScope(actor, { ...opening, sourceVersions: [edited] }, () => true),
    { code: 'authority_denied' });
  assert.deepEqual(store.records.get(paths('androidQuestionScopes', runId)).sourceVersions, [original]);

  const registration = { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest: opening.scopeDigest,
    sourceRevision: 1, sourceVersions: [original], cloudAi: true, sync: false, share: false, policyIds: opening.policyIds,
    textInputSha256 };
  const pttAudio = { acquisitionEndMs: 5_000, acquisitionStartMs: 1_000,
    audioSegments: [{ endMs: 5_000, id: 'voice', mimeType: 'audio/wav', serializedBytes: 8_000,
      sha256: 'a'.repeat(64), startMs: 1_000 }], clockDomain: 'demo', contextRef: 'audio-context', frames: [] };
  const { textInputSha256: _omitted, ...withoutInput } = registration;
  const other = { ...original, sourceId: 'local-unrelated-note' };
  // The scope must name exactly the originals the grant bound: none, an edited version or an extra original is refused.
  for (const rejected of [withoutInput, { ...registration, textInputSha256: 'b'.repeat(64) },
    { ...registration, pttAudio }, { ...registration, policyIds: [textPolicies[0].id] },
    { ...registration, sourceVersions: [] }, { ...registration, sourceVersions: [edited] },
    { ...registration, sourceVersions: [original, other] }, { ...registration, sourceVersions: [other] }]) {
    await assert.rejects(authority.execute(actor, rejected), { code: 'authority_denied' });
  }
  // Another requester cannot attach a typed input digest to an ordinary scope.
  const ordinary = { ownerId, requesterId: 'web-principal', explicitRequest: true };
  const plainScope = { ...registration, scopeId: 'plain-scope', policyIds: [plain.id], sourceVersions: [] };
  await assert.rejects(authority.execute(ordinary, plainScope), { code: 'authority_denied' });
  const { textInputSha256: _plain, ...plainWithoutInput } = plainScope;
  assert.equal((await authority.execute(ordinary, plainWithoutInput)).cloudAi, true);
  assert.equal((await authority.execute(actor, registration)).leaseGeneration, 0);
  assert.equal(store.records.get(paths('scopes', runId)).textInputSha256, textInputSha256);
  assert.deepEqual(store.records.get(paths('scopes', runId)).sourceVersions, [original]);

  const lease = { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
    requestKey: runId, workflow: 'text_goal', deadlineMs: opening.deadlineMs };
  await assert.rejects(authority.execute(actor, { ...lease, workflow: 'ptt_goal' }), { code: 'authority_denied' });
  await assert.rejects(authority.execute(actor, { ...lease, deadlineMs: opening.deadlineMs + 1 }), { code: 'authority_denied' });
  const currentLease = await authority.execute(actor, lease);
  assert.equal(currentLease.deadlineMs, opening.deadlineMs);
  const snapshot = { operation: 'snapshot', workspaceId, scopeId: runId, runId };
  const current = await authority.execute(actor, snapshot);
  assert.equal(current.cloudAi, true);
  assert.equal(current.leaseGeneration, currentLease.generation);
  assert.deepEqual(current.sourceVersions, [original]);
  await assert.rejects(authority.execute(actor, { operation: 'register_ptt_query', workspaceId, scopeId: runId, runId,
    leaseGeneration: currentLease.generation, serverSequence: current.serverSequence, priorQueryDigest: null,
    queryDigest: '5'.repeat(64) }), { code: 'stale_lease' });

  const read = { ...snapshot, operation: 'completed_question_snapshot', scopeDigest: opening.scopeDigest };
  await assert.rejects(authority.execute(actor, read), { code: 'authority_denied' });
  for (const [stepIndex, policy] of textPolicies.entries()) {
    const effectId = `text-measure-${stepIndex}`;
    const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId,
      effectId, stepIndex, leaseGeneration: currentLease.generation, epoch: current.epoch,
      sourceRevision: current.sourceRevision, serverSequence: current.serverSequence, deadlineMs: opening.deadlineMs,
      scopeDigest: opening.scopeDigest, policyDigest: policy.digest, payloadSha256: String(stepIndex).repeat(64) };
    const claim = { operation: 'claim_measurement', workspaceId, scopeId: runId, runId, idempotencyKey: 'measure-' + stepIndex,
      binding, policyId: policy.id, effectSha256: 'b'.repeat(64), sourceVersions: [original], textInputSha256 };
    await assert.rejects(authority.execute(actor, { ...claim, mediaSha256: 'a'.repeat(64) }), { code: 'invalid_request' });
    // Every model step repeats the input digest the grant bound and reads exactly the bound originals.
    const { textInputSha256: _digest, ...undigested } = claim;
    for (const [rejected, code] of [[undigested, 'capture_binding_mismatch'],
      [{ ...claim, textInputSha256: 'b'.repeat(64) }, 'capture_binding_mismatch'],
      [{ ...claim, sourceVersions: [] }, 'stale_authority']]) {
      await assert.rejects(authority.execute(actor, rejected), { code });
    }
    const voicePolicy = voicePolicies[stepIndex + 1];
    await assert.rejects(authority.execute(actor, { ...claim, policyId: voicePolicy.id,
      binding: { ...binding, policyDigest: voicePolicy.digest } }), { code: 'policy_denied' });
    assert.equal((await authority.execute(actor, claim)).dispatch, true);
    const outcome = { operation: 'question_verify_measurement', workspaceId, scopeId: runId, runId,
      scopeDigest: opening.scopeDigest, effectId, effectSha256: claim.effectSha256, receiptSha256: 'e'.repeat(64) };
    const observed = (kind, extra = {}) => (input) => ({ evidenceId: `text-${kind}-${stepIndex}`,
      bindingSha256: input.bindingSha256, kind: input.kind, observedAtMs: now, ...extra });
    assert.equal((await authority.verifyAndroidQuestionOutcome(actor, outcome, observed('measure'))).verified, true);

    const reservationId = `text-reservation-${stepIndex}`;
    const reservation = { operation: 'reserve', workspaceId, scopeId: runId, runId,
      idempotencyKey: 'reserve-' + stepIndex, coreReservationId: reservationId, binding: { ...binding, effectId: reservationId },
      policyId: policy.id, attempts: 1, cloudAttempts: 1, permitExpiresAtMs: 20_000, sourceVersions: [original], textInputSha256 };
    const { textInputSha256: _reserved, ...unboundReservation } = reservation;
    await assert.rejects(authority.execute(actor, unboundReservation), { code: 'capture_binding_mismatch' });
    const permit = await authority.execute(actor, reservation);
    const invocation = { workspaceId, scopeId: runId, runId, effectId: `text-invoke-${stepIndex}`,
      effectSha256: String(stepIndex + 3).repeat(64), reservationId, receiptId: permit.receiptId };
    const dispatch = { ...invocation, operation: 'claim_dispatch', idempotencyKey: 'invoke-' + stepIndex,
      payloadSha256: binding.payloadSha256, policyDigest: policy.digest, textInputSha256 };
    const { textInputSha256: _dispatched, ...unboundDispatch } = dispatch;
    await assert.rejects(authority.execute(actor, { ...unboundDispatch, idempotencyKey: 'unbound-' + stepIndex }),
      { code: 'binding_mismatch' });
    assert.equal((await authority.execute(actor, dispatch)).dispatch, true);
    const invoked = { ...outcome, operation: 'question_verify_invocation', effectId: invocation.effectId,
      effectSha256: invocation.effectSha256 };
    assert.equal((await authority.verifyAndroidQuestionOutcome(actor, invoked, observed('invoke', { observedCloud: 1 }))).verified,
      true);
  }
  const run = store.records.get(paths('runs', runId));
  assert.equal(run.workflow, 'text_goal');
  assert.equal(run.complete, true);
  assert.equal(run.cloudCharged, 2);
  const restored = await authority.execute(actor, read);
  assert.equal(restored.cloudAi, true);
  assert.equal(restored.leaseGeneration, currentLease.generation);
  store.records.set(devicePath, { ...device, revoked: true });
  await assert.rejects(authority.execute(actor, read), { code: 'authority_denied' });
  store.records.set(devicePath, device);
  now = opening.deadlineMs;
  await assert.rejects(authority.execute(actor, snapshot), { code: 'expired' });
  assert.equal((await authority.execute(actor, read)).cloudAi, true);
});

test('Android text authority serves a typed answer whose explanation needed no model step', async () => {
  const store = memoryStore();
  const { ownerId, workspaceId, sessionId: requesterSessionId } = scope;
  const actor = { ownerId, workspaceId, requesterSessionId, requesterId: 'text-principal', generation: 1,
    role, explicitRequest: true };
  const paths = workspacePaths(ownerId, workspaceId);
  store.records.set(paths('androidDeviceSessions', requesterSessionId), { requesterId: actor.requesterId, generation: 1, revoked: false });
  const textPolicies = ['plan', 'explain'].map((task, index) => ({ attempts: 1, cloudAttempts: 1, countTokens: true,
    androidQuestion: true, id: 'android-text-' + task, task, digest: String(index + 6).repeat(64), workflow: 'text_goal' }));
  let now = 1_000;
  const authority = createAuthority({ store, policies: textPolicies, clock: () => now });
  const runId = 'grounded-text-run';
  const textInputSha256 = createHash('sha256').update('Which synthetic note mentions the harbor?').digest('hex');
  const original = { sourceId: 'local-harbor-note', contentRevision: 3, rowRevision: 4, contentDigest: 'c'.repeat(64),
    tombstoneGeneration: 0, accessEpoch: 2 };
  const opening = { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId, scopeDigest: 'e'.repeat(64),
    deadlineMs: 46_000, textInputSha256, sourceVersions: [original], policyIds: textPolicies.map(({ id }) => id) };
  await authority.approveAndroidQuestionScope(actor, opening, () => true);
  await authority.execute(actor, { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest: opening.scopeDigest,
    sourceRevision: 1, sourceVersions: [original], cloudAi: true, sync: false, share: false, policyIds: opening.policyIds,
    textInputSha256 });
  const lease = await authority.execute(actor, { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
    requestKey: runId, workflow: 'text_goal', deadlineMs: opening.deadlineMs });
  const current = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: runId, runId });
  const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId,
    effectId: 'plan-measure', stepIndex: 0, leaseGeneration: lease.generation, epoch: current.epoch,
    sourceRevision: current.sourceRevision, serverSequence: current.serverSequence, deadlineMs: opening.deadlineMs,
    scopeDigest: opening.scopeDigest, policyDigest: textPolicies[0].digest, payloadSha256: '1'.repeat(64) };
  const read = { operation: 'completed_question_snapshot', workspaceId, scopeId: runId, runId, scopeDigest: opening.scopeDigest };
  const observed = (extra = {}) => (input) => ({ evidenceId: 'grounded-' + input.kind, bindingSha256: input.bindingSha256,
    kind: input.kind, observedAtMs: now, ...extra });
  const verify = { workspaceId, scopeId: runId, runId, scopeDigest: opening.scopeDigest, receiptSha256: 'f'.repeat(64) };

  await authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId, idempotencyKey: 'plan-measure',
    binding, policyId: textPolicies[0].id, effectSha256: 'b'.repeat(64), sourceVersions: [original], textInputSha256 });
  await authority.verifyAndroidQuestionOutcome(actor, { ...verify, operation: 'question_verify_measurement',
    effectId: 'plan-measure', effectSha256: 'b'.repeat(64) }, observed());
  await assert.rejects(authority.execute(actor, read), { code: 'authority_denied' });
  const permit = await authority.execute(actor, { operation: 'reserve', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'plan-reserve', coreReservationId: 'plan-reservation', binding: { ...binding, effectId: 'plan-reservation' },
    policyId: textPolicies[0].id, attempts: 1, cloudAttempts: 1, permitExpiresAtMs: 20_000, sourceVersions: [original],
    textInputSha256 });
  await authority.execute(actor, { operation: 'claim_dispatch', workspaceId, scopeId: runId, runId, idempotencyKey: 'plan-invoke',
    effectId: 'plan-invoke', effectSha256: '3'.repeat(64), reservationId: 'plan-reservation', receiptId: permit.receiptId,
    payloadSha256: binding.payloadSha256, policyDigest: textPolicies[0].digest, textInputSha256 });
  // A claimed but unverified plan is not a finished answer.
  await assert.rejects(authority.execute(actor, read), { code: 'authority_denied' });
  await authority.verifyAndroidQuestionOutcome(actor, { ...verify, operation: 'question_verify_invocation',
    effectId: 'plan-invoke', effectSha256: '3'.repeat(64) }, observed({ observedCloud: 1 }));

  // A reconciled plan alone does not say whether the explanation needs a model step: the app may have stopped
  // before measuring it. The read-only completed snapshot stays closed until the device settles the run.
  const run = store.records.get(paths('runs', runId));
  assert.equal(run.complete, false);
  assert.equal(run.cloudCharged, 1);
  await assert.rejects(authority.execute(actor, read), { code: 'authority_denied' });
  const settle = { operation: 'settle_question', workspaceId, scopeId: runId, runId, scopeDigest: opening.scopeDigest };
  await assert.rejects(authority.execute(actor, { ...settle, scopeDigest: '2'.repeat(64) }), { code: 'authority_denied' });
  assert.deepEqual(await authority.execute(actor, settle), { complete: true });
  assert.equal(store.records.get(paths('runs', runId)).complete, true);
  assert.deepEqual(await authority.execute(actor, settle), { complete: true });

  // Core rendered the explanation from the read original: a settled run opens no further model step.
  const explain = { ...binding, effectId: 'explain-measure', stepIndex: 1, policyDigest: textPolicies[1].digest,
    payloadSha256: '2'.repeat(64) };
  await assert.rejects(authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'explain-measure', binding: explain, policyId: textPolicies[1].id, effectSha256: 'd'.repeat(64),
    sourceVersions: [original], textInputSha256 }), { code: 'claim_closed' });
  await assert.rejects(authority.execute(actor, { operation: 'reserve', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'explain-reserve', coreReservationId: 'explain-reservation', binding: { ...explain, effectId: 'explain-reservation' },
    policyId: textPolicies[1].id, attempts: 1, cloudAttempts: 1, permitExpiresAtMs: 20_000, sourceVersions: [original],
    textInputSha256 }), { code: 'claim_closed' });
  now = opening.deadlineMs;
  const restored = await authority.execute(actor, read);
  assert.equal(restored.cloudAi, true);
  assert.deepEqual(restored.sourceVersions, [original]);
  assert.equal(restored.leaseGeneration, lease.generation);
  await assert.rejects(authority.execute(actor, settle), { code: 'expired' });
});

test('Android text authority refuses to settle a run that stopped with an open step', async () => {
  const store = memoryStore();
  const { ownerId, workspaceId, sessionId: requesterSessionId } = scope;
  const actor = { ownerId, workspaceId, requesterSessionId, requesterId: 'text-principal', generation: 1,
    role, explicitRequest: true };
  const paths = workspacePaths(ownerId, workspaceId);
  store.records.set(paths('androidDeviceSessions', requesterSessionId), { requesterId: actor.requesterId, generation: 1, revoked: false });
  const textPolicies = ['plan', 'explain'].map((task, index) => ({ attempts: 1, cloudAttempts: 1, countTokens: true,
    androidQuestion: true, id: 'android-text-' + task, task, digest: String(index + 6).repeat(64), workflow: 'text_goal' }));
  let now = 1_000;
  const authority = createAuthority({ store, policies: textPolicies, clock: () => now });
  const runId = 'open-text-run';
  const textInputSha256 = createHash('sha256').update('Which synthetic note mentions the pier?').digest('hex');
  const original = { sourceId: 'local-pier-note', contentRevision: 1, rowRevision: 1, contentDigest: 'b'.repeat(64),
    tombstoneGeneration: 0, accessEpoch: 1 };
  const opening = { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId, scopeDigest: 'f'.repeat(64),
    deadlineMs: 46_000, textInputSha256, sourceVersions: [original], policyIds: textPolicies.map(({ id }) => id) };
  await authority.approveAndroidQuestionScope(actor, opening, () => true);
  await authority.execute(actor, { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest: opening.scopeDigest,
    sourceRevision: 1, sourceVersions: [original], cloudAi: true, sync: false, share: false, policyIds: opening.policyIds,
    textInputSha256 });
  const lease = await authority.execute(actor, { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
    requestKey: runId, workflow: 'text_goal', deadlineMs: opening.deadlineMs });
  const current = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: runId, runId });
  const settle = { operation: 'settle_question', workspaceId, scopeId: runId, runId, scopeDigest: opening.scopeDigest };
  await assert.rejects(authority.execute(actor, settle), { code: 'step_not_ready' });
  const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId,
    effectId: 'plan-measure', stepIndex: 0, leaseGeneration: lease.generation, epoch: current.epoch,
    sourceRevision: current.sourceRevision, serverSequence: current.serverSequence, deadlineMs: opening.deadlineMs,
    scopeDigest: opening.scopeDigest, policyDigest: textPolicies[0].digest, payloadSha256: '1'.repeat(64) };
  await authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId, idempotencyKey: 'plan-measure',
    binding, policyId: textPolicies[0].id, effectSha256: 'b'.repeat(64), sourceVersions: [original], textInputSha256 });
  // A measured step without a reconciled reservation keeps the run open.
  await assert.rejects(authority.execute(actor, settle), { code: 'step_not_ready' });
  const permit = await authority.execute(actor, { operation: 'reserve', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'plan-reserve', coreReservationId: 'plan-reservation', binding: { ...binding, effectId: 'plan-reservation' },
    policyId: textPolicies[0].id, attempts: 1, cloudAttempts: 1, permitExpiresAtMs: 20_000, sourceVersions: [original],
    textInputSha256 }).catch((error) => error);
  // Reserving needs a confirmed measurement, so the open plan stays open; a stopped run never completes.
  assert.equal(permit.code, 'measurement_required');
  await assert.rejects(authority.execute(actor, settle), { code: 'step_not_ready' });
  now = opening.deadlineMs;
  await assert.rejects(authority.execute(actor, { ...settle }), { code: 'expired' });
  await assert.rejects(authority.execute(actor, { operation: 'completed_question_snapshot', workspaceId, scopeId: runId, runId,
    scopeDigest: opening.scopeDigest }), { code: 'authority_denied' });
});

test('an Android typed run whose deadline passed with every opened step reconciled restores without settle', async () => {
  const store = memoryStore();
  const { ownerId, workspaceId, sessionId: requesterSessionId } = scope;
  const actor = { ownerId, workspaceId, requesterSessionId, requesterId: 'text-principal', generation: 1,
    role, explicitRequest: true };
  const other = { ...actor, requesterSessionId: 'other-android', requesterId: 'other-principal' };
  const paths = workspacePaths(ownerId, workspaceId);
  for (const device of [actor, other]) {
    store.records.set(paths('androidDeviceSessions', device.requesterSessionId),
      { requesterId: device.requesterId, generation: 1, revoked: false });
  }
  let now = 1_000;
  const authority = createAuthority({ store, policies: androidTextPolicies, clock: () => now });
  const settled = await planOnlyRun({ authority, actor, workspaceId, runId: 'unsettled-plan', now: () => now });
  const open = await planOnlyRun({ authority, actor, workspaceId, runId: 'open-plan', now: () => now, reconcile: false });

  // Before the deadline the run could still open its explanation, so only settle completes it.
  await assert.rejects(authority.execute(actor, settled.read), { code: 'authority_denied' });
  now = settled.deadlineMs - 1;
  await assert.rejects(authority.execute(actor, settled.read), { code: 'authority_denied' });

  // From the deadline no step can open, so a run whose opened steps are all reconciled is finished.
  now = settled.deadlineMs;
  const restored = await authority.execute(actor, settled.read);
  assert.equal(restored.cloudAi, true);
  assert.equal(restored.leaseGeneration, settled.lease.generation);
  assert.equal(store.records.get(paths('runs', 'unsettled-plan')).complete, false, 'reading does not complete the run');
  // A run with an unreconciled dispatch stays closed, and another requester cannot read the finished one.
  await assert.rejects(authority.execute(actor, open.read), { code: 'authority_denied' });
  await assert.rejects(authority.execute(other, settled.read), { code: 'authority_denied' });
});

test('after its deadline neither a voice run nor a typed run with a measured unsettled step restores without completion', async () => {
  const store = memoryStore();
  const { ownerId, workspaceId, sessionId: requesterSessionId } = scope;
  const actor = { ownerId, workspaceId, requesterSessionId, requesterId: 'deadline-principal', generation: 1,
    role, explicitRequest: true };
  const paths = workspacePaths(ownerId, workspaceId);
  store.records.set(paths('androidDeviceSessions', requesterSessionId), { requesterId: actor.requesterId, generation: 1, revoked: false });
  let now = 1_000;
  const authority = createAuthority({ store, policies: [...androidTextPolicies, ...androidVoicePolicies], clock: () => now });
  const settled = await planOnlyRun({ authority, actor, workspaceId, runId: 'deadline-plan', now: () => now });
  const measured = await planOnlyRun({ authority, actor, workspaceId, runId: 'deadline-explain-measured', now: () => now,
    measureExplanation: true });
  const voice = await asrOnlyVoiceRun({ authority, actor, workspaceId, runId: 'deadline-voice', now: () => now });
  assert.equal(store.records.get(paths('measurements', ['deadline-explain-measured', 1])).confirmedAtMs, now,
    'the explanation was measured');

  now = settled.deadlineMs;
  // Control: the plan-only typed run whose opened steps are all reconciled restores from its deadline.
  assert.equal((await authority.execute(actor, settled.read)).cloudAi, true);
  // A measured explanation never reserved or reconciled keeps the typed run closed after the deadline.
  await assert.rejects(authority.execute(actor, measured.read), { code: 'authority_denied' });
  // The deadline path is for Android typed text runs only: a voice run with its transcription reconciled stays closed.
  await assert.rejects(authority.execute(actor, voice.read), { code: 'authority_denied' });
  for (const runId of ['deadline-explain-measured', 'deadline-voice']) {
    assert.equal(store.records.get(paths('runs', runId)).complete, false, runId + ' was not completed by the reads');
  }
  // Only a completed voice run restores.
  store.records.set(paths('runs', 'deadline-voice'), { ...store.records.get(paths('runs', 'deadline-voice')), complete: true });
  assert.equal((await authority.execute(actor, voice.read)).cloudAi, true);
});
