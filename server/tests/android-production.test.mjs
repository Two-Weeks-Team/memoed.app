// Production Android verifiers on an in-memory store: Key Attestation enrollment
// and device-signed question receipts. Chains are synthetic (synthetic root);
// a real device chain is NOT_RUN here.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';

import { createAndroidKeyAttestation, encodeAttestationChain } from '../src/android-attestation.mjs';
import { createAndroidQuestionVerification } from '../src/android-question.mjs';
import { createAndroidQuestionVerifier, receiptBytes, receiptFields } from '../src/android-receipt.mjs';
import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createAndroidDeviceEnrollment } from '../src/provisioning.mjs';
import { createAttestationAuthority, keyDescription } from './attestation-fixture.mjs';
import { androidTextPolicies, planOnlyRun } from './android-text-fixture.mjs';
import { deviceReceiptBytes } from '../src/device-receipt.mjs';

const ownerId = 'owner-synthetic';
const workspaceId = 'workspace-synthetic';
const signing = 'ab'.repeat(32);
const appId = '1:111:android:abc123';
const debugAppId = '1:111:android:def456';
const apps = [
  { packageName: 'co.twoweeks.memoedagent', firebaseAppId: appId, signingCertSha256: signing },
  { packageName: 'co.twoweeks.memoedagent.debug', firebaseAppId: debugAppId, signingCertSha256: 'cd'.repeat(32) },
];
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const base64 = (bytes) => Buffer.from(bytes).toString('base64url');

const hybridPolicies = [{ ...androidTextPolicies[0], id: 'android-text-hybrid-plan', digest: '8'.repeat(64),
  attempts: 2, androidHybrid: true }, androidTextPolicies[1]];

async function hybridHarness() {
  const h = await harness();
  const enrolled = await h.enroll({ ownerId }, await h.candidate());
  const authority = createAuthority({ store: h.store, policies: hybridPolicies, clock: h.clock.get });
  const actor = { ownerId, workspaceId, requesterSessionId: enrolled.sessionId, requesterId: enrolled.requesterId,
    generation: 1, role: 'android_requester', explicitRequest: true };
  return { ...h, authority, actor, paths: workspacePaths(ownerId, workspaceId) };
}

for (const source of ['on_device', 'in_cloud']) test('Android typed hybrid settles ' + source + ' without inventing attempts', async () => {
  const h = await hybridHarness(), runId = 'hybrid-' + source;
  const run = await planOnlyRun({ authority: h.authority, actor: h.actor, workspaceId, runId, now: h.clock.get,
    policies: hybridPolicies, observation: { inferenceSource: source, observedLocal: source === 'on_device' ? 1 : 0,
      observedCloud: source === 'in_cloud' ? 1 : 0 } });
  const reservation = h.store.records.get(h.paths('reservations', [runId, runId + ':reservation']));
  assert.equal(reservation.status, source === 'on_device' ? 'reconciled' : 'unknown_consumption');
  assert.deepEqual(reservation.outcome, { observedLocal: source === 'on_device' ? 1 : 0,
    observedCloud: source === 'in_cloud' ? 1 : 0, verifiedUnused: source === 'on_device' ? 1 : 0,
    verifiedUnusedCloud: source === 'on_device' ? 1 : 0 });
  assert.deepEqual(await h.authority.execute(h.actor, { operation: 'settle_question', workspaceId,
    scopeId: runId, runId, scopeDigest: run.read.scopeDigest }), { complete: true });
  assert.equal((await h.authority.execute(h.actor, run.read)).scopeDigest, run.read.scopeDigest);
  const settled = h.store.records.get(h.paths('runs', runId));
  assert.equal(settled.charged, source === 'on_device' ? 1 : 2);
  assert.equal(settled.cloudCharged, source === 'on_device' ? 0 : 1);
  // Ending a known answer never refunds the unobserved local fallback, nor widens Goal2.
  assert.equal(settled.maxAttempts ?? 2, 2);
});

test('Android hybrid policy permits exact cloud subset1/1 and rejects a local subset result', async () => {
  const h = await hybridHarness();
  const run = await planOnlyRun({ authority: h.authority, actor: h.actor, workspaceId, runId: 'hybrid-subset', now: h.clock.get,
    policies: hybridPolicies, attempts: 1, observation: { inferenceSource: 'in_cloud', observedLocal: 0, observedCloud: 1 } });
  assert.equal(h.store.records.get(h.paths('reservations', ['hybrid-subset', 'hybrid-subset:reservation'])).status, 'reconciled');
  assert.deepEqual(await h.authority.execute(h.actor, { operation: 'settle_question', workspaceId,
    scopeId: 'hybrid-subset', runId: 'hybrid-subset', scopeDigest: run.read.scopeDigest }), { complete: true });
  await assert.rejects(planOnlyRun({ authority: h.authority, actor: h.actor, workspaceId, runId: 'hybrid-bad-subset',
    now: h.clock.get, policies: hybridPolicies, attempts: 1,
    observation: { inferenceSource: 'on_device', observedLocal: 1, observedCloud: 0 } }), { code: 'question_observation_unverified' });
});

test('Android hybrid marker cannot expand voice, explain, Capture or another lane', () => {
  for (const patch of [{ task: 'explain' }, { workflow: 'ptt_goal' }, { workflow: 'capture' },
    { androidQuestion: false, webQuestion: true }, { attempts: 3 }, { cloudAttempts: 2 }]) {
    assert.throws(() => createAuthority({ store: {}, policies: [{ ...hybridPolicies[0], ...patch }] }),
      { code: 'policy_denied' });
  }
});

test('Android ready-to-unavailable measurement admits one fresh cloud subset without reusing the failed claim', async () => {
  const h = await hybridHarness(), runId = 'hybrid-measure-unavailable';
  await planOnlyRun({ authority: h.authority, actor: h.actor, workspaceId, runId, now: h.clock.get,
    policies: hybridPolicies, attempts: 1, localUnavailable: true,
    beforeCloudClaim: async (claim) => {
      for (const patch of [{ selectedMode: 'prefer_on_device' },
        { binding: { ...claim.binding, payloadSha256: '9'.repeat(64) } },
        { binding: { ...claim.binding, effectId: runId + ':measure' } }]) {
        await assert.rejects(h.authority.execute(h.actor, { ...claim, ...patch }), { code: 'idempotency_conflict' });
      }
    },
    observation: { inferenceSource: 'in_cloud', observedLocal: 0, observedCloud: 1 } });
  const reservation = h.store.records.get(h.paths('reservations', [runId, runId + ':reservation']));
  assert.equal(reservation.attempts, 1);
  assert.equal(reservation.status, 'reconciled');
  const failed = h.store.records.get(h.paths('androidQuestionEffects', [runId, runId + ':measure']));
  assert.equal(failed.localUnavailable, true);
  assert.ok(failed.confirmed);
  const measured = h.store.records.get(h.paths('measurements', [runId, 0]));
  const scope = h.store.records.get(h.paths('scopes', runId));
  await assert.rejects(h.authority.execute(h.actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
    binding: { ...measured.binding, effectId: runId + ':third-measure' }, idempotencyKey: runId + ':third-measure',
    selectedMode: 'only_in_cloud', policyId: hybridPolicies[0].id, effectSha256: '8'.repeat(64),
    sourceVersions: scope.sourceVersions, textInputSha256: scope.textInputSha256 }), { code: 'idempotency_conflict' });
  await assert.rejects(planOnlyRun({ authority: h.authority, actor: h.actor, workspaceId, runId: 'bad-subset-reservation',
    now: h.clock.get, policies: hybridPolicies, attempts: 2, localUnavailable: true,
    observation: { inferenceSource: 'in_cloud', observedLocal: 0, observedCloud: 1 } }), { code: 'policy_denied' });
});

test('Android hybrid receipts sign source and refuse downgrade, tampering and unknown provenance', async () => {
  const h = await harness(), enrolled = await h.enroll({ ownerId }, await h.candidate());
  const paths = workspacePaths(ownerId, workspaceId), runId = 'signed-hybrid';
  const grant = { requesterSessionId: enrolled.sessionId, generation: 1, scopeDigest: 'd'.repeat(64),
    textInputSha256: 'c'.repeat(64), androidHybrid: true };
  h.store.records.set(paths('androidQuestionScopes', runId), grant);
  const verifier = createAndroidQuestionVerifier({ store: h.store, apps, clock: h.clock.get });
  const binding = { ownerId, workspaceId, requesterSessionId: enrolled.sessionId, requesterId: enrolled.requesterId,
    generation: 1, runId, scopeDigest: grant.scopeDigest, kind: 'invoke_sdk', effectId: 'typed-invoke',
    effectSha256: 'b'.repeat(64), admittedAtMs: h.clock.get(), bindingSha256: 'e'.repeat(64), androidHybridPlan: true };
  const values = { ownerId, workspaceId, requesterSessionId: enrolled.sessionId, generation: 1, runId,
    scopeDigest: grant.scopeDigest, effectId: binding.effectId, effectSha256: binding.effectSha256, kind: 'invoke_sdk',
    inputSha256: grant.textInputSha256, outcome: 'sdk_typed_plan_returned_v2', observedAtMs: h.clock.get(), inferenceSource: 'on_device' };
  async function signed(v, version = 'memoed-android-question-receipt@2', fields = [...receiptFields, 'inferenceSource']) {
    const signature = base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, h.device.privateKey,
      deviceReceiptBytes(version, v, fields)));
    return base64(Buffer.from(JSON.stringify({ ...v, signature })));
  }
  const read = (r) => verifier.readObservation({ ...binding, receiptSha256: sha256(r) }, r);
  const receipt = await signed(values);
  assert.equal((await read(receipt))?.inferenceSource, 'on_device');
  const unavailable = await signed({ ...values, kind: 'measure_input', outcome: 'input_measurement_failed', inferenceSource: null });
  const measure = { ...binding, kind: 'measure_input', androidHybridMode: 'prefer_on_device', receiptSha256: sha256(unavailable) };
  assert.equal((await verifier.readObservation(measure, unavailable))?.localUnavailable, true);
  assert.equal(await verifier.readObservation({ ...measure, androidHybridMode: 'only_in_cloud' }, unavailable), null);
  assert.equal(await read(await signed({ ...values, inferenceSource: 'unknown' })), null);
  const forged = JSON.parse(Buffer.from(receipt, 'base64url')); forged.inferenceSource = 'in_cloud';
  assert.equal(await read(base64(Buffer.from(JSON.stringify(forged)))), null);
  const { inferenceSource: _source, ...old } = values;
  const legacy = await signed({ ...old, outcome: 'sdk_returned' }, 'memoed-android-question-receipt@1', receiptFields);
  assert.equal(await read(legacy), null);
  // An old cloud-only registration keeps its old signature contract.
  h.store.records.set(paths('androidQuestionScopes', runId), { ...grant, androidHybrid: false });
  assert.equal((await read(legacy))?.observedCloud, 1);
  assert.equal(await read(receipt), null);
});

function memoryStore() {
  const records = new Map();
  return {
    records,
    runTransaction: (decide) => decide({ get: async (path) => structuredClone(records.get(path) ?? null),
      set: (path, value) => records.set(path, structuredClone(value)), delete: (path) => records.delete(path) }),
  };
}

const statusList = (revoked = []) => ({ revokedSerials: async () => new Set(revoked) });

async function harness({ revoked = [], status } = {}) {
  let now = 10_000;
  const store = memoryStore();
  const ca = createAttestationAuthority();
  const attestation = createAndroidKeyAttestation({ store, apps, clock: () => now, rootPems: [ca.rootPem],
    statusList: status ?? statusList(revoked), allowDebugPackage: true });
  const enroll = createAndroidDeviceEnrollment({ store, clock: () => now, verifyEnrollment: attestation.verifyEnrollment });
  const device = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', device.publicKey));
  async function candidate({ sessionId = 'android-session', firebaseAppId = appId, description = {}, chain, challenge } = {}) {
    const issued = challenge ?? (await attestation.issueChallenge({ ownerId },
      { operation: 'issue_android_enrollment_challenge', workspaceId, sessionId })).challenge;
    const proofChain = chain ?? ca.chain({ devicePublicKey: spki,
      description: keyDescription({ challenge: Buffer.from(issued, 'base64url'), signingDigests: [signing], ...description }) });
    return { workspaceId, sessionId, firebaseAppId, publicKey: base64(spki), enrollmentProof: encodeAttestationChain(proofChain) };
  }
  return { store, ca, attestation, enroll, device, spki, candidate, clock: { set: (value) => { now = value; }, get: () => now } };
}

test('Key Attestation enrollment admits a hardware P-256 key bound to an issued challenge, once', async () => {
  const h = await harness();
  const selection = await h.candidate();
  const enrolled = await h.enroll({ ownerId }, selection);
  assert.equal(enrolled.firebaseAppId, appId);
  const session = h.store.records.get(workspacePaths(ownerId, workspaceId)('androidDeviceSessions', 'android-session'));
  assert.deepEqual(session.attestation, { securityLevel: 'trusted_environment', packageName: 'co.twoweeks.memoedagent',
    attestationVersion: 200, deviceLocked: true, verifiedBootState: 'verified' });
  // The same challenge cannot enroll another session or the same one again.
  await assert.rejects(h.enroll({ ownerId }, { ...selection, sessionId: 'android-session-2' }), { code: 'provisioning_denied' });
  await assert.rejects(h.enroll({ ownerId }, selection), { code: 'provisioning_denied' });
  const strongbox = await h.candidate({ sessionId: 'strongbox-session', description: { securityLevel: 2, purposes: [2, 3] } });
  assert.equal((await h.attestation.verifyEnrollment({ ownerId, ...strongbox })).attestation.securityLevel, 'strongbox');
  const debug = await h.candidate({ sessionId: 'debug-session', firebaseAppId: debugAppId,
    description: { packageName: 'co.twoweeks.memoedagent.debug', signingDigests: ['cd'.repeat(32)] } });
  assert.equal((await h.attestation.verifyEnrollment({ ownerId, ...debug })).attestation.packageName, 'co.twoweeks.memoedagent.debug');
});

test('Key Attestation refuses tampered chains, foreign roots, wrong challenges, packages, signers and key properties', async () => {
  const h = await harness();
  const reject = async (selection, reason, owner = ownerId) => {
    await assert.rejects(h.attestation.verifyEnrollment({ ownerId: owner, ...selection }), { code: 'provisioning_denied', reason }, reason);
  };
  const good = await h.candidate();
  // Tampering: one byte of the leaf's signed attestation data changes.
  const parts = good.enrollmentProof.split('.');
  const leaf = Buffer.from(parts[0], 'base64url');
  const at = leaf.indexOf(Buffer.from('co.twoweeks.memoedagent'));
  leaf[at] ^= 0x01;
  await reject({ ...good, enrollmentProof: [base64(leaf), ...parts.slice(1)].join('.') }, 'chain_signature');
  await reject({ ...good, enrollmentProof: parts.slice(0, 1).join('.') }, 'chain_length');
  await reject({ ...good, enrollmentProof: parts[0] + '.!!' }, 'chain_encoding');

  // A chain to a different (unpinned) root, and the production Google anchors.
  const foreign = createAttestationAuthority('Other Root');
  const challenge = (await h.attestation.issueChallenge({ ownerId }, { operation: 'x', workspaceId, sessionId: 'android-session' })).challenge;
  const description = keyDescription({ challenge: Buffer.from(challenge, 'base64url'), signingDigests: [signing] });
  await reject(await h.candidate({ chain: foreign.chain({ devicePublicKey: h.spki, description }), challenge }), 'root');
  const google = createAndroidKeyAttestation({ store: h.store, apps, statusList: statusList(), clock: h.clock.get, allowDebugPackage: true });
  await assert.rejects(google.verifyEnrollment({ ownerId, ...await h.candidate() }), { reason: 'root' });

  // Challenge: not issued, other session, other owner, expired.
  await reject(await h.candidate({ challenge: randomBytes(32).toString('base64url') }), 'challenge');
  await reject({ ...await h.candidate(), sessionId: 'other-session' }, 'challenge');
  await reject(await h.candidate(), 'challenge', 'other-owner');
  const expiring = await h.candidate();
  h.clock.set(h.clock.get() + 120_000);
  await reject(expiring, 'challenge');

  // Application identity and signing certificate.
  await reject(await h.candidate({ description: { packageName: 'co.example.other' } }), 'package');
  await reject(await h.candidate({ description: { packageName: 'co.twoweeks.memoedagent.debug' } }), 'package');
  await reject(await h.candidate({ description: { signingDigests: ['ef'.repeat(32)] } }), 'signing_certificate');
  await reject(await h.candidate({ description: { signingDigests: [signing, 'ef'.repeat(32)] } }), 'signing_certificate');
  await reject(await h.candidate({ firebaseAppId: '1:111:android:999' }), 'firebase_app');

  // Key properties and security level.
  await reject(await h.candidate({ description: { securityLevel: 0 } }), 'security_level');
  await reject(await h.candidate({ description: { purposes: [1, 2] } }), 'key_purpose');
  await reject(await h.candidate({ description: { origin: 2 } }), 'key_properties');
  await reject(await h.candidate({ description: { curve: 2 } }), 'key_properties');
  await reject(await h.candidate({ description: { attestationVersion: 2 } }), 'attestation_version');
  const other = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  await reject({ ...await h.candidate(), publicKey: base64(await crypto.subtle.exportKey('spki', other.publicKey)) }, 'public_key');
  await reject(await h.candidate({ description: { challenge: randomBytes(16) } }), 'challenge');
});

test('Key Attestation consults the revocation status list and fails closed without it', async () => {
  const revoked = await harness({ revoked: ['3'] });
  await assert.rejects(revoked.attestation.verifyEnrollment({ ownerId, ...await revoked.candidate() }), { reason: 'revoked' });
  const unavailable = await harness({ status: { revokedSerials: async () => {
    throw Object.assign(new Error('provisioning_denied'), { code: 'provisioning_denied', reason: 'status_list_unavailable' });
  } } });
  await assert.rejects(unavailable.attestation.verifyEnrollment({ ownerId, ...await unavailable.candidate() }),
    { reason: 'status_list_unavailable' });
});

test('the status list honors max-age, normalizes serials and refuses when no list was ever fetched', async () => {
  const { createAttestationStatusList } = await import('../src/android-attestation.mjs');
  let now = 0;
  let calls = 0;
  let fail = false;
  const fetchImpl = async () => {
    calls++;
    if (fail) throw new Error('offline');
    return new Response(JSON.stringify({ entries: { '00AbC1': { status: 'REVOKED' } } }),
      { headers: { 'cache-control': 'public, max-age=60' } });
  };
  const list = createAttestationStatusList({ fetchImpl, clock: () => now, maxStaleMs: 1_000_000 });
  assert.deepEqual([...await list.revokedSerials()], ['abc1']);
  now = 59_000;
  await list.revokedSerials();
  assert.equal(calls, 1);
  now = 61_000;
  fail = true;
  assert.deepEqual([...await list.revokedSerials()], ['abc1']);
  assert.equal(calls, 2);
  now = 2_000_000;
  await assert.rejects(list.revokedSerials(), { reason: 'status_list_unavailable' });
  const never = createAttestationStatusList({ fetchImpl: async () => { throw new Error('offline'); } });
  await assert.rejects(never.revokedSerials(), { reason: 'status_list_unavailable' });
});

async function questionHarness() {
  const h = await harness();
  const enrolled = await h.enroll({ ownerId }, await h.candidate());
  const policies = ['ptt_asr', 'plan', 'explain'].map((task, index) => ({ id: 'android-' + task, task,
    digest: String(index + 1).repeat(64), workflow: 'ptt_goal', attempts: 1, cloudAttempts: 1, countTokens: true, androidQuestion: true }));
  const authority = createAuthority({ store: h.store, policies, clock: h.clock.get });
  const verifier = createAndroidQuestionVerifier({ store: h.store, apps, clock: h.clock.get });
  const route = createAndroidQuestionVerification({ authority, verification: verifier });
  const actor = { ownerId, workspaceId, requesterSessionId: enrolled.sessionId, requesterId: enrolled.requesterId,
    generation: 1, role: 'android_requester', explicitRequest: true };
  const runId = 'voice-run';
  const pttAudio = { acquisitionEndMs: 5_000, acquisitionStartMs: 1_000,
    audioSegments: [{ endMs: 5_000, id: 'voice', mimeType: 'audio/wav', serializedBytes: 8_000,
      sha256: 'a'.repeat(64), startMs: 1_000 }], clockDomain: 'demo', contextRef: 'audio-context', frames: [] };
  const pttAudioSha256 = sha256(JSON.stringify(pttAudio));
  const opening = { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
    scopeDigest: 'd'.repeat(64), deadlineMs: h.clock.get() + 45_000, pttAudioSha256, policyIds: policies.map(({ id }) => id) };
  async function sign(values, key = h.device.privateKey) {
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, receiptBytes(values));
    return base64(Buffer.from(JSON.stringify({ ...values, signature: base64(signature) })));
  }
  return { ...h, authority, verifier, route, actor, runId, pttAudio, pttAudioSha256, opening, policies, sign };
}

test('Android questions: the server grant binds input, deadline and policies, and requires an attested session', async () => {
  const q = await questionHarness();
  const granted = await q.route(q.actor, q.opening);
  assert.deepEqual(granted, { verified: true, runId: q.runId, scopeDigest: q.opening.scopeDigest, grant: {
    runId: q.runId, scopeDigest: q.opening.scopeDigest, inputSha256: q.pttAudioSha256, deadlineMs: q.opening.deadlineMs,
    policyIds: [...q.opening.policyIds].sort(), policyDigests: ['3', '2', '1'].map((digit) => digit.repeat(64)) } });
  const sessionPath = workspacePaths(ownerId, workspaceId)('androidDeviceSessions', q.actor.requesterSessionId);
  const session = q.store.records.get(sessionPath);
  q.store.records.set(sessionPath, { ...session, attestation: undefined });
  await assert.rejects(q.route(q.actor, { ...q.opening, scopeId: 'other-run', runId: 'other-run' }), { code: 'authority_denied' });
  q.store.records.set(sessionPath, { ...session, attestation: { ...session.attestation, packageName: 'co.twoweeks.memoedagent.debug' } });
  await assert.rejects(q.route(q.actor, { ...q.opening, scopeId: 'other-run', runId: 'other-run' }), { code: 'authority_denied' });
});

test('Android questions: only a receipt signed by the enrolled key for the bound effect and input settles it, once', async () => {
  const q = await questionHarness();
  const { actor, authority, runId, opening, policies } = q;
  await q.route(actor, opening);
  await authority.execute(actor, { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest: opening.scopeDigest,
    sourceRevision: 1, sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds: opening.policyIds, pttAudio: q.pttAudio });
  const lease = await authority.execute(actor, { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
    requestKey: runId, workflow: 'ptt_goal', deadlineMs: opening.deadlineMs });
  const current = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: runId, runId });
  const effectId = 'voice-measure';
  const effectSha256 = 'b'.repeat(64);
  const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId,
    effectId, stepIndex: 0, leaseGeneration: lease.generation, epoch: current.epoch, sourceRevision: current.sourceRevision,
    serverSequence: current.serverSequence, deadlineMs: opening.deadlineMs, scopeDigest: opening.scopeDigest,
    policyDigest: policies[0].digest, payloadSha256: 'c'.repeat(64) };
  assert.equal((await authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'measure-once', binding, policyId: policies[0].id, effectSha256, sourceVersions: [],
    mediaSha256: q.pttAudioSha256 })).dispatch, true);

  const signed = { ownerId, workspaceId, requesterSessionId: actor.requesterSessionId, generation: 1, runId,
    scopeDigest: opening.scopeDigest, effectId, effectSha256, kind: 'measure_input', inputSha256: q.pttAudioSha256,
    outcome: 'input_measured', observedAtMs: q.clock.get() };
  assert.deepEqual(Object.keys(signed), receiptFields);
  const outcome = async (deviceReceipt, overrides = {}) => q.route(actor, { operation: 'question_verify_measurement', workspaceId,
    scopeId: runId, runId, scopeDigest: opening.scopeDigest, effectId, effectSha256,
    receiptSha256: sha256(deviceReceipt), deviceReceipt, ...overrides });
  const unverified = { code: 'question_observation_unverified' };
  const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  await assert.rejects(outcome(await q.sign(signed, stranger.privateKey)), unverified);
  await assert.rejects(outcome(await q.sign({ ...signed, inputSha256: 'f'.repeat(64) })), unverified);
  await assert.rejects(outcome(await q.sign({ ...signed, outcome: 'sdk_returned' })), unverified);
  await assert.rejects(outcome(await q.sign({ ...signed, effectSha256: '9'.repeat(64) })), unverified);
  await assert.rejects(outcome(await q.sign({ ...signed, observedAtMs: q.clock.get() + 60_000 })), unverified);
  const good = await q.sign(signed);
  await assert.rejects(outcome(good, { receiptSha256: 'e'.repeat(64) }), unverified);
  await assert.rejects(q.route(actor, { operation: 'question_verify_measurement', workspaceId, scopeId: runId, runId,
    scopeDigest: opening.scopeDigest, effectId, effectSha256, receiptSha256: sha256(good) }), unverified);
  const settled = await outcome(good);
  assert.deepEqual(settled, { verified: true, runId, scopeDigest: opening.scopeDigest, effectId,
    observation: { evidence: 'device_signed_receipt', providerUsageObservedByServer: false } });
  // The settled effect cannot be re-settled with another receipt.
  await assert.rejects(outcome(await q.sign({ ...signed, observedAtMs: q.clock.get() - 1 })), { code: 'outcome_conflict' });

  const reservationId = 'voice-reservation';
  const permit = await authority.execute(actor, { operation: 'reserve', workspaceId, scopeId: runId, runId,
    idempotencyKey: 'reserve-once', coreReservationId: reservationId, binding: { ...binding, effectId: reservationId },
    policyId: policies[0].id, attempts: 1, cloudAttempts: 1, permitExpiresAtMs: q.clock.get() + 20_000,
    sourceVersions: [], mediaSha256: q.pttAudioSha256 });
  const invocation = { effectId: 'voice-asr', effectSha256: '4'.repeat(64) };
  assert.equal((await authority.execute(actor, { operation: 'claim_dispatch', workspaceId, scopeId: runId, runId,
    ...invocation, reservationId, receiptId: permit.receiptId, idempotencyKey: 'invoke-once',
    payloadSha256: binding.payloadSha256, policyDigest: binding.policyDigest, mediaSha256: q.pttAudioSha256 })).dispatch, true);
  const invoked = { ...signed, ...invocation, kind: 'invoke_sdk', outcome: 'sdk_returned' };
  const invoke = (deviceReceipt) => q.route(actor, { operation: 'question_verify_invocation', workspaceId, scopeId: runId, runId,
    scopeDigest: opening.scopeDigest, ...invocation, receiptSha256: sha256(deviceReceipt), deviceReceipt });
  // A receipt reused from the measurement does not match the invocation binding.
  await assert.rejects(invoke(good), unverified);
  const sessionPath = workspacePaths(ownerId, workspaceId)('androidDeviceSessions', actor.requesterSessionId);
  const session = q.store.records.get(sessionPath);
  q.store.records.set(sessionPath, { ...session, revoked: true });
  await assert.rejects(invoke(await q.sign(invoked)), { code: 'authority_denied' });
  q.store.records.set(sessionPath, session);
  const done = await invoke(await q.sign(invoked));
  assert.equal(done.verified, true);
  assert.equal(done.observation.providerUsageObservedByServer, false);
});
