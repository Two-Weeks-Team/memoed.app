// Cross-language vectors: bytes produced by the iOS (Swift) and web (TypeScript)
// client code pass the server's own verifiers unchanged. The vectors are written by
// tests/vectors/generate-ios-vector.py (compiles the client's Swift) and
// tests/vectors/generate-web-vector.mjs (imports the client's TypeScript); this test
// only reads them. Synthetic identifiers and per-run test keys.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createDeviceQuestionVerification } from '../src/device-question.mjs';
import { createPairProofStore, proofBytes } from '../src/device-proof.mjs';
import { createIosEnrollment, iosEnrollmentBytes } from '../src/ios-enrollment.mjs';
import { createIosQuestionVerifier, iosReceiptBytes, iosReceiptVersion } from '../src/ios-receipt.mjs';
import { createDeviceEnrollment } from '../src/provisioning.mjs';
import { createWebEnrollment, webEnrollmentBytes } from '../src/web-enrollment.mjs';
import { createWebQuestionVerifier, webReceiptBytes, webReceiptVersion } from '../src/web-receipt.mjs';
import { memoryStore } from './memory-store.mjs';

const read = (name) => JSON.parse(readFileSync(new URL('./vectors/' + name, import.meta.url), 'utf8'));
const ios = read('ios-question-vector.json');
const web = read('web-question-vector.json');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const keyIdOf = (publicKey) => sha256(JSON.stringify(publicKey));
const text = (bytes) => Buffer.from(bytes).toString('utf8');

const lanes = [
  { name: 'iOS', vector: ios, role: 'ios_requester', sessions: 'iosDeviceSessions', grants: 'iosQuestionScopes',
    receiptVersion: iosReceiptVersion, receiptBytes: iosReceiptBytes,
    enrollment: (store, clock, options = {}) => createIosEnrollment({ store, appIds: [ios.firebaseAppId], clock,
      allowDebugEnrollment: options.allowDebugEnrollment ?? true }),
    seedChallenge(store) {
      store.records.set(workspacePaths(ios.ownerId, ios.workspaceId)('iosEnrollmentChallenges', ios.enrollment.challenge),
        { sessionId: ios.sessionId, issuedAtMs: ios.enrollment.issuedAtMs, expiresAtMs: ios.enrollment.expiresAtMs });
    },
    verifier: (store, clock, options = {}) => createIosQuestionVerifier({ store, appIds: [ios.firebaseAppId], clock,
      allowDebugEnrollment: options.allowDebugEnrollment ?? true }) },
  { name: 'web', vector: web, role: 'web_requester', sessions: 'webDeviceSessions', grants: 'webQuestionScopes',
    receiptVersion: webReceiptVersion, receiptBytes: webReceiptBytes,
    enrollment: (store, clock) => createWebEnrollment({ store, appIds: [web.firebaseAppId], clock }),
    seedChallenge(store) {
      store.records.set(workspacePaths(web.ownerId, web.workspaceId)('webEnrollmentNonces', [web.sessionId, web.enrollment.nonce]),
        { issuedAtMs: web.enrollment.issuedAtMs, expiresAtMs: web.enrollment.expiresAtMs });
    },
    verifier: (store, clock) => createWebQuestionVerifier({ store, appIds: [web.firebaseAppId], clock }) },
];

async function enrolled(lane, options) {
  const store = memoryStore();
  const now = lane.vector.nowMs + 100;
  lane.seedChallenge(store);
  const { verifyEnrollment } = lane.enrollment(store, () => now, options);
  const enroll = createDeviceEnrollment({ store, verifyEnrollment, clock: () => now, role: lane.role });
  const selection = JSON.parse(lane.vector.enrollment.body).selection;
  const result = await enroll({ ownerId: lane.vector.ownerId }, selection);
  const session = store.records.get(workspacePaths(lane.vector.ownerId, lane.vector.workspaceId)(lane.sessions, lane.vector.sessionId));
  return { store, now, result, session, enroll, selection };
}

test('client vectors carry the expected client provenance', () => {
  assert.equal(ios.keyStorage, 'software_simulator');
  assert.deepEqual(ios.client.compiled, ['WireJSON', 'IOSRegistration', 'SoftwareSigner', 'IOSAuthorityClient',
    'IOSEnrollment.register', 'IOSQuestionRun.deviceReceipt', 'IOSCaptureInput.manifest', 'IOSCaptureInput.claim']);
  assert.equal(web.client.file, 'apps/companion/src/cloud/web-authority.ts');
  for (const vector of [ios, web]) assert.equal(vector.proofs.length, 3);
});

test('the clients sign exactly the bytes the server reconstructs', () => {
  const iosSelection = JSON.parse(ios.enrollment.body).selection;
  assert.equal(text(iosEnrollmentBytes({ ownerId: ios.ownerId, workspaceId: ios.workspaceId, sessionId: ios.sessionId,
    firebaseAppId: ios.firebaseAppId, publicKey: iosSelection.publicKey, challenge: ios.enrollment.challenge, stage: 'debug' })),
  ios.enrollment.signedJson);
  const webProof = JSON.parse(Buffer.from(JSON.parse(web.enrollment.body).selection.enrollmentProof, 'base64url').toString('utf8'));
  assert.equal(text(webEnrollmentBytes(webProof)), web.enrollment.signedJson);
  for (const lane of lanes) {
    const receipt = lane.vector.receipt;
    assert.equal(receipt.version, lane.receiptVersion);
    assert.equal(text(lane.receiptBytes(receipt)), receipt.signedJson, lane.name);
    assert.equal(sha256(receipt.deviceReceipt), receipt.receiptSha256, lane.name);
    for (const exchange of lane.vector.proofs) {
      const proof = JSON.parse(Buffer.from(exchange.proof, 'base64url').toString('utf8'));
      assert.equal(proof.keyId, keyIdOf(lane.vector.publicKey), lane.name + ' keyId');
      assert.equal(proof.bodySha256, sha256(exchange.body), lane.name + ' body digest');
      if (exchange.signedJson) assert.equal(text(proofBytes(proof)), exchange.signedJson, lane.name);
    }
  }
});

for (const lane of lanes) {
  test(`${lane.name}: the client's enrollment request enrolls its key with the server`, async () => {
    const { result, session, store, enroll, selection } = await enrolled(lane);
    assert.deepEqual({ ...result, requesterId: undefined }, { workspaceId: lane.vector.workspaceId, sessionId: lane.vector.sessionId,
      firebaseAppId: lane.vector.firebaseAppId, requesterId: undefined, generation: 1 });
    assert.equal(session.publicKey, lane.vector.publicKey);
    assert.equal(session.revoked, false);
    assert.equal(store.records.get(workspacePaths(lane.vector.ownerId, lane.vector.workspaceId)('deviceKeys', lane.vector.publicKey)).role,
      lane.role);
    // The same challenge or nonce enrolls once.
    await assert.rejects(enroll({ ownerId: lane.vector.ownerId }, { ...selection, sessionId: lane.vector.sessionId + '-2' }),
      { code: 'provisioning_denied' });
    // Another account cannot replay the client's request.
    await assert.rejects(enrolled({ ...lane, vector: { ...lane.vector, ownerId: 'other-owner' },
      seedChallenge: (target) => lane.seedChallenge(target) }), { code: 'provisioning_denied' });
  });

  test(`${lane.name}: the client's proofs authenticate its proven commands once each`, async () => {
    const { store, now, result } = await enrolled(lane);
    const proofs = createPairProofStore({ store, clock: () => now });
    const paths = workspacePaths(lane.vector.ownerId, lane.vector.workspaceId);
    for (const exchange of lane.vector.proofs) {
      const { nonce, generation, issuedAtMs, expiresAtMs } = exchange.challenge;
      store.records.set(paths('deviceNonces', [lane.role, lane.vector.sessionId, nonce]),
        { keyId: keyIdOf(lane.vector.publicKey), generation, issuedAtMs, expiresAtMs, usedAtMs: null });
      const body = sha256(exchange.body);
      const command = JSON.parse(exchange.body);
      const tampered = await proofs.verify({ ownerId: lane.vector.ownerId, bodySha256: sha256(exchange.body + ' '),
        proof: exchange.proof });
      assert.equal(tampered, null);
      const actor = await proofs.verify({ ownerId: lane.vector.ownerId, bodySha256: body, proof: exchange.proof });
      assert.deepEqual(actor, { role: lane.role, workspaceId: lane.vector.workspaceId, ownerId: lane.vector.ownerId,
        requesterId: result.requesterId, generation: 1, explicitRequest: command.operation === 'register_scope',
        firebaseAppId: lane.vector.firebaseAppId, requesterSessionId: lane.vector.sessionId });
      assert.equal(await proofs.verify({ ownerId: lane.vector.ownerId, bodySha256: body, proof: exchange.proof }), null);
    }
  });

  test(`${lane.name}: the server verifier accepts the client's receipt through the verification route`, async () => {
    const { store, now, result } = await enrolled(lane);
    const receipt = lane.vector.receipt;
    store.records.set(workspacePaths(lane.vector.ownerId, lane.vector.workspaceId)(lane.grants, receipt.runId), {
      requesterSessionId: lane.vector.sessionId, generation: 1, scopeDigest: receipt.scopeDigest,
      textInputSha256: receipt.textInputSha256 });
    const verifier = lane.verifier(store, () => now + 1_234);
    const binding = { kind: receipt.kind, ownerId: lane.vector.ownerId, requesterId: result.requesterId,
      requesterSessionId: lane.vector.sessionId, generation: 1, workspaceId: lane.vector.workspaceId, runId: receipt.runId,
      scopeDigest: receipt.scopeDigest, effectId: receipt.effectId, effectSha256: receipt.effectSha256,
      receiptSha256: receipt.receiptSha256, admittedAtMs: now, deadlineMs: now + 40_000, bindingSha256: 'd'.repeat(64) };
    const verifyExchange = lane.vector.proofs.find((exchange) => exchange.path.endsWith('-question-verification'));
    const command = JSON.parse(verifyExchange.body);
    assert.equal(command.deviceReceipt, receipt.deviceReceipt);
    let observed;
    const route = createDeviceQuestionVerification({ role: lane.role, verification: verifier, authority: {
      async verifyDeviceQuestionOutcome(actor, input, readObservation) {
        observed = await readObservation(binding);
        return { verified: observed !== null, runId: input.runId, scopeDigest: input.scopeDigest, effectId: input.effectId };
      } } });
    const response = await route({ role: lane.role, workspaceId: lane.vector.workspaceId }, command);
    assert.equal(response.verified, true);
    assert.equal(observed.evidenceId, 'receipt:' + receipt.receiptSha256);
    assert.equal(observed.observedCloud, 1);
    assert.equal(response.observation.providerUsageObservedByServer, false);
    // A changed receipt, binding or input is refused.
    const decoded = JSON.parse(Buffer.from(receipt.deviceReceipt, 'base64url').toString('utf8'));
    const forged = Buffer.from(JSON.stringify({ ...decoded, observedAtMs: decoded.observedAtMs + 1 })).toString('base64url');
    assert.equal(await verifier.readObservation({ ...binding, receiptSha256: sha256(forged) }, forged), null);
    assert.equal(await verifier.readObservation({ ...binding, effectSha256: 'e'.repeat(64) }, receipt.deviceReceipt), null);
    assert.equal(await verifier.readObservation({ ...binding, kind: 'measure_input' }, receipt.deviceReceipt), null);
  });
}

test('iOS: debug enrollment and its receipts stop when the debug stage is turned off', async () => {
  const lane = lanes[0];
  await assert.rejects(enrolled(lane, { allowDebugEnrollment: false }), { code: 'provisioning_denied', reason: 'debug_stage_disabled' });
  const { store, now, result } = await enrolled(lane);
  const receipt = ios.receipt;
  store.records.set(workspacePaths(ios.ownerId, ios.workspaceId)('iosQuestionScopes', receipt.runId), {
    requesterSessionId: ios.sessionId, generation: 1, scopeDigest: receipt.scopeDigest, textInputSha256: receipt.textInputSha256 });
  const binding = { kind: receipt.kind, ownerId: ios.ownerId, requesterId: result.requesterId, requesterSessionId: ios.sessionId,
    generation: 1, workspaceId: ios.workspaceId, runId: receipt.runId, scopeDigest: receipt.scopeDigest, effectId: receipt.effectId,
    effectSha256: receipt.effectSha256, receiptSha256: receipt.receiptSha256, admittedAtMs: now, deadlineMs: now + 40_000,
    bindingSha256: 'd'.repeat(64) };
  assert.ok(await lane.verifier(store, () => now + 1_234).readObservation(binding, receipt.deviceReceipt));
  assert.equal(await lane.verifier(store, () => now + 1_234, { allowDebugEnrollment: false })
    .readObservation(binding, receipt.deviceReceipt), null);
});

// These manifests and selected measurement/reservation fields are emitted by the app's
// compiled Swift builders, then exercised through the real authority implementation.
for (const vector of ios.capture ?? []) test(`iOS Swift ${vector.kind} Capture fields pass real scope, measurement, reserve and dispatch`, async () => {
  const store = memoryStore(), now = ios.nowMs, deadlineMs = now + 120_000;
  const {runId, media, task} = vector, scopeDigest = 'a'.repeat(64), workspaceId = ios.workspaceId;
  const canonical = value => value === null || typeof value !== 'object' ? JSON.stringify(value) : Array.isArray(value)
    ? '[' + value.map(canonical).join(',') + ']' : '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  const policy = {id: 'ios-capture-' + task, digest: '8'.repeat(64), attempts: 1, cloudAttempts: 1,
    workflow: 'capture', task, countTokens: true, iosQuestion: true, capturePolicyId: 'ios-capture-v1'};
  const authority = createAuthority({store, policies: [policy], clock: () => now});
  const actor = {ownerId: ios.ownerId, workspaceId, requesterSessionId: ios.sessionId,
    requesterId: ios.requesterId, generation: 1, role: 'ios_requester', explicitRequest: true};
  const paths = workspacePaths(actor.ownerId, workspaceId);
  store.records.set(paths('iosDeviceSessions', ios.sessionId), {requesterId: ios.requesterId, generation: 1, revoked: false});
  const opening = {operation: 'capture_scope_ready', workspaceId, scopeId: runId, runId, scopeDigest,
    deadlineMs, policyIds: [policy.id], media};
  await assert.rejects(authority.approveDeviceQuestionScope(actor,
    {...opening, media: {...media, contextRef: 'wrong-original-id'}}, async () => true), {code: 'capture_binding_mismatch'});
  await authority.approveDeviceQuestionScope(actor, opening, async () => true);
  await authority.execute(actor, {operation: 'register_scope', workspaceId, scopeId: runId, runId, scopeDigest,
    sourceRevision: 1, sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds: [policy.id],
    captureMediaSha256: sha256(canonical(media))});
  const lease = await authority.execute(actor, {operation: 'acquire_lease', workspaceId, scopeId: runId, runId,
    goalId: runId, requestKey: runId, workflow: 'capture', grantId: runId, analysisOnly: true,
    audioChunks: media.audioSegments.length, includeVision: media.frames.length > 0, deadlineMs});
  const current = await authority.execute(actor, {operation: 'snapshot', workspaceId, scopeId: runId, runId});
  const binding = {workspaceId, scopeId: runId, requestKey: runId, requesterId: actor.requesterId, runId,
    effectId: runId + ':measure', stepIndex: 0, leaseGeneration: lease.generation, epoch: current.epoch,
    sourceRevision: current.sourceRevision, serverSequence: current.serverSequence,
    deadlineMs, scopeDigest, policyDigest: policy.digest, payloadSha256: 'd'.repeat(64)};
  const measurement = {operation: 'claim_measurement', workspaceId, scopeId: runId, binding, sourceVersions: [],
    idempotencyKey: 'capture-measure', effectSha256: 'e'.repeat(64), policyId: policy.id, ...vector.measurement};
  const legacy = {...measurement, mediaSha256: vector.dispatch.mediaSha256}; delete legacy.capture;
  await assert.rejects(authority.execute(actor, legacy), {code: 'capture_binding_mismatch'});
  assert.equal((await authority.execute(actor, measurement)).dispatch, true);
  await authority.confirmMeasurement(actor, {workspaceId, binding, effectSha256: measurement.effectSha256, observedAtMs: now});
  const reserve = {operation: 'reserve', workspaceId, scopeId: runId, runId, binding: {...binding, effectId: runId + ':reservation'},
    idempotencyKey: 'capture-reserve', coreReservationId: runId + ':reservation', policyId: policy.id,
    attempts: 1, cloudAttempts: 1, permitExpiresAtMs: now + 30_000, sourceVersions: [], ...vector.reservation};
  const legacyReserve = {...reserve, mediaSha256: vector.dispatch.mediaSha256}; delete legacyReserve.capture;
  await assert.rejects(authority.execute(actor, legacyReserve), {code: 'capture_binding_mismatch'});
  const permit = await authority.execute(actor, reserve);
  assert.equal((await authority.execute(actor, {operation: 'claim_dispatch', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'capture-invoke', effectId: runId + ':invoke', effectSha256: 'f'.repeat(64),
    reservationId: permit.reservationId, receiptId: permit.receiptId, policyDigest: policy.digest,
    payloadSha256: binding.payloadSha256, ...vector.dispatch})).dispatch, true);
});
