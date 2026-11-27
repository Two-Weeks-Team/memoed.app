// iOS and web question lanes over HTTP on demo Firebase: Auth emulator ID tokens
// (anonymous for iOS, Google for the web), demo Firestore, real P-256 enrollment
// proofs, device proofs and signed receipts, CORS and the authority export.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp as deleteAdminApp, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getFirestore as getAdminFirestore } from 'firebase-admin/firestore';
import { deleteApp, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider, connectAuthEmulator, createUserWithEmailAndPassword, getAuth, signInAnonymously, signInWithCredential,
} from 'firebase/auth';

import { proofBytes } from '../src/device-proof.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';
import { iosEnrollmentBytes } from '../src/ios-enrollment.mjs';
import { iosReceiptBytes } from '../src/ios-receipt.mjs';
import { createDemoAuthorityService } from '../src/main.mjs';
import { exportQuestionEvents } from '../src/question-events.mjs';
import { webEnrollmentBytes } from '../src/web-enrollment.mjs';
import { webReceiptBytes } from '../src/web-receipt.mjs';
import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { androidTextPolicies, planOnlyRun } from './android-text-fixture.mjs';

const projectId = process.env.GCLOUD_PROJECT;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(authHost ?? '', /^127\.0\.0\.1:\d+$/u);
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const encode = (data) => Buffer.from(data).toString('base64url');
const p256 = { name: 'ECDSA', namedCurve: 'P-256' };
const ecdsa = { name: 'ECDSA', hash: 'SHA-256' };
const iosApp = '1:42:ios:abc123';
const webApp = '1:42:web:def456';
const webOrigin = 'https://memoed-app-20261125.web.app';
const policy = (flag, workflow, task, digest) => ({ id: flag + '-' + task, task, digest: sha256(digest), workflow, attempts: 1,
  cloudAttempts: 1, countTokens: true, [flag]: true });
const iosText = ['plan', 'explain'].map((task) => policy('iosQuestion', 'text_goal', task, 'ios-' + task));
const webText = ['plan', 'explain'].map((task) => policy('webQuestion', 'text_goal', task, 'web-' + task));

test('Android hybrid 2/1 local refund and cloud UNKNOWN settle in Firestore transactions', async () => {
  const admin = initializeAdminApp({ projectId }, 'android-hybrid-' + randomUUID());
  try {
    const store = createFirestoreAuthorityStore(getAdminFirestore(admin));
    const policies = [{ ...androidTextPolicies[0], androidHybrid: true, attempts: 2 }, androidTextPolicies[1]];
    for (const [source, localUnavailable] of [['on_device', false], ['in_cloud', false], ['in_cloud', true]]) {
      const ownerId = randomUUID(), workspaceId = randomUUID(), runId = randomUUID();
      const paths = workspacePaths(ownerId, workspaceId);
      const actor = { ownerId, workspaceId, requesterId: 'synthetic-android', requesterSessionId: 'synthetic-session',
        generation: 1, role: 'android_requester', explicitRequest: true };
      await store.runTransaction(async (tx) => tx.set(paths('androidDeviceSessions', actor.requesterSessionId),
        { requesterId: actor.requesterId, generation: 1, revoked: false }));
      const authority = createAuthority({ store, policies, clock: () => 10_000 });
      const run = await planOnlyRun({ authority, actor, workspaceId, runId, now: () => 10_000, policies,
        localUnavailable, attempts: localUnavailable ? 1 : 2,
        observation: { inferenceSource: source, observedLocal: source === 'on_device' ? 1 : 0,
          observedCloud: source === 'in_cloud' ? 1 : 0 } });
      assert.deepEqual(await authority.execute(actor, { operation: 'settle_question', workspaceId, scopeId: runId,
        runId, scopeDigest: run.read.scopeDigest }), { complete: true });
      assert.equal((await authority.execute(actor, run.read)).scopeDigest, run.read.scopeDigest);
      const saved = await store.runTransaction((tx) => tx.get(paths('runs', runId)));
      assert.equal(saved.charged, source === 'on_device' || localUnavailable ? 1 : 2);
      assert.equal(saved.cloudCharged, source === 'on_device' ? 0 : 1);
    }
  } finally { await deleteAdminApp(admin); }
});

// One device's client: owner-only calls, proven calls and signed receipts.
function deviceClient({ origin, idToken, appCheck, role, workspaceId, sessionId, ownerId, key, browserOrigin }) {
  async function send(path, command, proof, token = appCheck) {
    const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json',
      authorization: 'Bearer ' + idToken, 'x-firebase-appcheck': token, ...(proof ? { 'x-memoed-requester-proof': proof } : {}),
      ...(browserOrigin ? { origin: browserOrigin } : {}) }, body: JSON.stringify(command) });
    return { status: response.status, cors: response.headers.get('access-control-allow-origin'), ...await response.json() };
  }
  async function proven(path, command, { explicitRequest = false, token } = {}) {
    const challenge = await send('/v0/authority', { operation: 'issue_device_challenge', workspaceId, sessionId, role });
    assert.equal(challenge.status, 200, JSON.stringify(challenge));
    const fields = { ...challenge.result, role, ownerId, workspaceId, sessionId, bodySha256: sha256(JSON.stringify(command)),
      explicitRequest };
    const signature = encode(await crypto.subtle.sign(ecdsa, key.privateKey, proofBytes(fields)));
    return send(path, command, encode(JSON.stringify({ ...fields, signature })), token);
  }
  return { send, proven };
}

async function receipt(key, bytes, values) {
  const signature = encode(await crypto.subtle.sign(ecdsa, key.privateKey, bytes(values)));
  return encode(JSON.stringify({ ...values, signature }));
}

test('an anonymous iOS account enrolls a debug-stage key and runs a verified question in the iOS lane', async () => {
  const workspaceId = randomUUID();
  const app = initializeApp({ projectId, apiKey: 'demo-only' }, 'ios-' + workspaceId);
  const admin = initializeAdminApp({ projectId }, 'ios-admin-' + workspaceId);
  let service;
  try {
    const auth = getAuth(app);
    connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
    const { user } = await signInAnonymously(auth);
    const ownerId = user.uid;
    const idToken = await user.getIdToken();
    const appChecks = [];
    service = await createDemoAuthorityService({ projectId, policies: iosText,
      verifyAppCheck: (token) => ['fixture-ios', 'fixture-web'].includes(token),
      verifyIosAppCheck: (token, binding) => appChecks.push(binding) > 0 && token === 'fixture-ios' && binding.firebaseAppId === iosApp,
      ios: { appIds: [iosApp], allowDebugEnrollment: true } });
    const origin = await service.listen();
    const key = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
    const publicKey = encode(await crypto.subtle.exportKey('spki', key.publicKey));
    const sessionId = 'ios-session';
    const role = 'ios_requester';
    const client = deviceClient({ origin, idToken, appCheck: 'fixture-ios', role, workspaceId, sessionId, ownerId, key });

    // Enrollment: owner-only challenge, then the key signs the enrollment bytes.
    assert.deepEqual(await client.send('/v0/authority', { operation: 'issue_device_challenge', workspaceId, sessionId, role }),
      { status: 403, cors: null, error: 'invalid_proof_scope' });
    const issued = await client.send('/v0/authority', { operation: 'issue_ios_enrollment_challenge', workspaceId, sessionId });
    assert.equal(issued.status, 200);
    assert.equal(issued.result.expiresAtMs - issued.result.issuedAtMs, 120_000);
    const keySignature = encode(await crypto.subtle.sign(ecdsa, key.privateKey, iosEnrollmentBytes({ ownerId, workspaceId,
      sessionId, firebaseAppId: iosApp, publicKey, challenge: issued.result.challenge, stage: 'debug' })));
    const register = { operation: 'register_ios_device', selection: { workspaceId, sessionId, firebaseAppId: iosApp, publicKey,
      enrollmentProof: encode(JSON.stringify({ stage: 'debug', challenge: issued.result.challenge, keySignature })) } };
    // The request's App Check token must come from the named iOS app.
    assert.deepEqual(await client.send('/v0/authority', register, undefined, 'fixture-web'),
      { status: 403, cors: null, error: 'provisioning_denied' });
    const enrolled = await client.send('/v0/authority', register);
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled));
    assert.equal(enrolled.result.generation, 1);
    assert.deepEqual(await client.send('/v0/authority', register), { status: 403, cors: null, error: 'provisioning_denied' });

    // A typed question with no original: grant, scope, lease, measurement claim and its signed receipt.
    const runId = randomUUID();
    const textInputSha256 = sha256('Where is the synthetic lighthouse?');
    const scopeDigest = sha256('ios-scope-' + runId);
    const deadlineMs = Date.now() + 45_000;
    const policyIds = iosText.map(({ id }) => id);
    const opening = { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId, scopeDigest, deadlineMs,
      textInputSha256, sourceVersions: [], policyIds };
    const granted = await client.proven('/v0/ios-question-verification', opening, { explicitRequest: true });
    assert.equal(granted.status, 200, JSON.stringify(granted));
    assert.equal(granted.result.grant.inputSha256, textInputSha256);
    const scope = await client.proven('/v0/authority', { operation: 'register_scope', workspaceId, scopeId: runId, runId,
      scopeDigest, sourceRevision: 1, sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds, textInputSha256 },
    { explicitRequest: true });
    assert.equal(scope.result.ownerId, ownerId);
    const lease = await client.proven('/v0/authority', { operation: 'acquire_lease', workspaceId, scopeId: runId, runId,
      workflow: 'text_goal', requestKey: runId, goalId: runId, deadlineMs }, { explicitRequest: true });
    assert.equal(lease.status, 200, JSON.stringify(lease));
    const current = (await client.proven('/v0/authority', { operation: 'snapshot', workspaceId, scopeId: runId, runId })).result;
    const plan = iosText.find(({ task }) => task === 'plan');
    const effectId = runId + ':measure-plan';
    const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: enrolled.result.requesterId, effectId,
      stepIndex: 0, leaseGeneration: lease.result.generation, scopeDigest, epoch: current.epoch, sourceRevision: 1,
      serverSequence: current.serverSequence, payloadSha256: sha256('payload'), policyDigest: plan.digest, deadlineMs,
      queryDigest: null };
    const claim = await client.proven('/v0/authority', { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256(effectId), effectSha256: sha256('effect'), mediaSha256: null, textInputSha256, binding,
      sourceVersions: [], policyId: plan.id });
    assert.equal(claim.result?.dispatch, true, JSON.stringify(claim));
    const values = { ownerId, workspaceId, requesterSessionId: sessionId, generation: 1, runId, scopeDigest, effectId,
      effectSha256: sha256('effect'), kind: 'measure_input', inputSha256: textInputSha256, outcome: 'input_measured',
      observedAtMs: Date.now() };
    const deviceReceipt = await receipt(key, iosReceiptBytes, values);
    const verify = { operation: 'question_verify_measurement', workspaceId, scopeId: runId, runId, scopeDigest, effectId,
      effectSha256: values.effectSha256, receiptSha256: sha256(deviceReceipt), deviceReceipt };
    // A proof with another platform's App Check token is refused at authentication (a reject event).
    assert.equal((await client.proven('/v0/ios-question-verification', verify, { token: 'fixture-web' })).error, 'authority_denied');
    const verified = await client.proven('/v0/ios-question-verification', verify);
    assert.deepEqual(verified, { status: 200, cors: null, result: { verified: true, runId, scopeDigest, effectId,
      observation: { evidence: 'device_signed_receipt', providerUsageObservedByServer: false, deviceKeyAttestation: 'debug' } } });

    // Consent withdrawn: the device revokes the run; a later permit is refused (a deny event).
    const revoked = await client.proven('/v0/authority', { operation: 'revoke', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256('revoke:' + runId) });
    assert.equal(revoked.result?.revoked, true, JSON.stringify(revoked));
    const late = await client.proven('/v0/authority', { operation: 'reserve', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256(effectId + ':reserve'), coreReservationId: runId + ':reserve-plan',
      binding: { ...binding, effectId: runId + ':reserve-plan' }, policyId: plan.id, sourceVersions: [], mediaSha256: null,
      textInputSha256, attempts: 1, cloudAttempts: 1, permitExpiresAtMs: Date.now() + 20_000 });
    assert.deepEqual([late.status, late.error], [409, 'stale_authority']);

    const exported = await exportQuestionEvents({ store: createFirestoreAuthorityStore(getAdminFirestore(admin)), ownerId,
      workspaceId, packetId: 'packet-ios', windowStart: new Date(Date.now() - 60_000).toISOString(),
      windowEnd: new Date(Date.now() + 60_000).toISOString() });
    assert.deepEqual(exported.events.map(({ kind }) => kind), ['claim', 'reject', 'revoke', 'deny']);
    assert.ok(exported.events.every((event) => event.run_id === runId && /Z$/u.test(event.at)));
    assert.ok(appChecks.every((entry) => entry.firebaseAppId === iosApp));
  } finally {
    await service?.close();
    await deleteApp(app);
    await deleteAdminApp(admin);
  }
});

test('a Google account enrolls a web key from the listed origin and verifies a receipt in the web lane', async () => {
  const workspaceId = randomUUID();
  const app = initializeApp({ projectId, apiKey: 'demo-only' }, 'web-' + workspaceId);
  const admin = initializeAdminApp({ projectId }, 'web-admin-' + workspaceId);
  let service;
  try {
    const auth = getAuth(app);
    connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
    const password = await createUserWithEmailAndPassword(auth, randomUUID() + '@example.test', 'SyntheticOnly-12345');
    const passwordToken = await password.user.getIdToken();
    const google = await signInWithCredential(auth, GoogleAuthProvider.credential(JSON.stringify({
      sub: 'synthetic-' + randomUUID(), email: 'web-synthetic@example.test', email_verified: true })));
    const ownerId = google.user.uid;
    const idToken = await google.user.getIdToken();
    service = await createDemoAuthorityService({ projectId, policies: webText,
      verifyAppCheck: (token) => ['fixture-ios', 'fixture-web'].includes(token),
      verifyWebAppCheck: (token, binding) => token === 'fixture-web' && binding.firebaseAppId === webApp,
      web: { appIds: [webApp], origins: [webOrigin] } });
    const origin = await service.listen();
    const key = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
    const publicKey = encode(await crypto.subtle.exportKey('spki', key.publicKey));
    const sessionId = 'web-session';
    const role = 'web_requester';
    const client = deviceClient({ origin, idToken, appCheck: 'fixture-web', role, workspaceId, sessionId, ownerId, key,
      browserOrigin: webOrigin });
    const begin = { operation: 'begin_web_enrollment', workspaceId, sessionId };
    const passwordClient = deviceClient({ origin, idToken: passwordToken, appCheck: 'fixture-web', role, workspaceId, sessionId,
      ownerId: password.user.uid, key });
    assert.deepEqual(await passwordClient.send('/v0/authority', begin), { status: 403, cors: null, error: 'account_required' });
    const nonce = await client.send('/v0/authority', begin);
    assert.equal(nonce.status, 200);
    assert.equal(nonce.cors, webOrigin);
    assert.equal(nonce.result.expiresAtMs - nonce.result.issuedAtMs, 30_000);
    const signed = { ownerId, workspaceId, sessionId, firebaseAppId: webApp, publicKey, ...nonce.result };
    const signature = encode(await crypto.subtle.sign(ecdsa, key.privateKey, webEnrollmentBytes(signed)));
    const register = { operation: 'register_web_device', selection: { workspaceId, sessionId, firebaseAppId: webApp, publicKey,
      enrollmentProof: encode(JSON.stringify({ ...signed, signature })) } };
    const enrolled = await client.send('/v0/authority', register);
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled));
    assert.deepEqual(await client.send('/v0/authority', register), { status: 403, cors: webOrigin, error: 'provisioning_denied' });

    const runId = randomUUID();
    const textInputSha256 = sha256('Which synthetic page mentions the harbour?');
    const scopeDigest = sha256('web-scope-' + runId);
    const deadlineMs = Date.now() + 90_000;
    const reading = { sourceId: 'reading-1', contentRevision: 1, rowRevision: 1, contentDigest: sha256('reading'),
      tombstoneGeneration: 0, accessEpoch: 1 };
    const policyIds = webText.map(({ id }) => id);
    const granted = await client.proven('/v0/web-question-verification', { operation: 'question_scope_ready', workspaceId,
      scopeId: runId, runId, scopeDigest, deadlineMs, textInputSha256, sourceVersions: [reading], policyIds }, { explicitRequest: true });
    assert.equal(granted.status, 200, JSON.stringify(granted));
    assert.equal(granted.cors, webOrigin);
    const scope = await client.proven('/v0/authority', { operation: 'register_scope', workspaceId, scopeId: runId, runId,
      scopeDigest, sourceRevision: 1, sourceVersions: [reading], cloudAi: true, sync: false, share: false, policyIds, textInputSha256 },
    { explicitRequest: true });
    assert.deepEqual(scope.result.sourceVersions, [reading]);
    const lease = await client.proven('/v0/authority', { operation: 'acquire_lease', workspaceId, scopeId: runId, runId,
      workflow: 'text_goal', requestKey: runId, goalId: runId, deadlineMs }, { explicitRequest: true });
    const current = (await client.proven('/v0/authority', { operation: 'snapshot', workspaceId, scopeId: runId, runId })).result;
    const plan = webText.find(({ task }) => task === 'plan');
    const effectId = runId + ':measure-plan';
    const claim = await client.proven('/v0/authority', { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256(effectId), effectSha256: sha256('effect'), mediaSha256: null, textInputSha256,
      binding: { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: enrolled.result.requesterId, effectId,
        stepIndex: 0, leaseGeneration: lease.result.generation, scopeDigest, epoch: current.epoch, sourceRevision: 1,
        serverSequence: current.serverSequence, payloadSha256: sha256('payload'), policyDigest: plan.digest, deadlineMs,
        queryDigest: null }, sourceVersions: [reading], policyId: plan.id });
    assert.equal(claim.result?.dispatch, true, JSON.stringify(claim));
    const values = { ownerId, workspaceId, requesterSessionId: sessionId, generation: 1, runId, scopeDigest, effectId,
      effectSha256: sha256('effect'), kind: 'measure_input', inputSha256: textInputSha256, outcome: 'input_measured',
      observedAtMs: Date.now(), inferenceSource: null };
    const deviceReceipt = await receipt(key, webReceiptBytes, values);
    const verified = await client.proven('/v0/web-question-verification', { operation: 'question_verify_measurement', workspaceId,
      scopeId: runId, runId, scopeDigest, effectId, effectSha256: values.effectSha256, receiptSha256: sha256(deviceReceipt),
      deviceReceipt });
    assert.deepEqual(verified, { status: 200, cors: webOrigin, result: { verified: true, runId, scopeDigest, effectId,
      observation: { evidence: 'device_signed_receipt', providerUsageObservedByServer: false } } });
    const reservationId = runId + ':reserve-plan', invocationId = runId + ':invoke-plan';
    const permit = await client.proven('/v0/authority', { operation: 'reserve', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256(reservationId), coreReservationId: reservationId, policyId: plan.id,
      sourceVersions: [reading], mediaSha256: null, textInputSha256, attempts: 1, cloudAttempts: 1,
      permitExpiresAtMs: Date.now() + 20_000,
      binding: { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: enrolled.result.requesterId,
        effectId: reservationId, stepIndex: 0, leaseGeneration: lease.result.generation, scopeDigest, epoch: current.epoch,
        sourceRevision: 1, serverSequence: current.serverSequence, payloadSha256: sha256('payload'), policyDigest: plan.digest,
        deadlineMs, queryDigest: null } });
    assert.equal(permit.status, 200, JSON.stringify(permit));
    const dispatched = await client.proven('/v0/authority', { operation: 'claim_dispatch', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256(invocationId), effectId: invocationId, effectSha256: sha256('invocation-effect'),
      reservationId, receiptId: permit.result.receiptId, payloadSha256: sha256('payload'), policyDigest: plan.digest,
      mediaSha256: null, textInputSha256 });
    assert.equal(dispatched.result?.dispatch, true, JSON.stringify(dispatched));
    const invocation = { ...values, effectId: invocationId, effectSha256: sha256('invocation-effect'), kind: 'invoke_sdk',
      outcome: 'sdk_returned', observedAtMs: Date.now(), inferenceSource: 'on_device' };
    const invocationReceipt = await receipt(key, webReceiptBytes, invocation);
    const confirmed = await client.proven('/v0/web-question-verification', { operation: 'question_verify_invocation', workspaceId,
      scopeId: runId, runId, scopeDigest, effectId: invocationId, effectSha256: invocation.effectSha256,
      receiptSha256: sha256(invocationReceipt), deviceReceipt: invocationReceipt });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed));
    const exported = await exportQuestionEvents({ store: createFirestoreAuthorityStore(getAdminFirestore(admin)), ownerId,
      workspaceId, packetId: 'packet-web-source', windowStart: new Date(Date.now() - 60_000).toISOString(),
      windowEnd: new Date(Date.now() + 60_000).toISOString() });
    const source = exported.events.find(event => event.inference_source);
    assert.equal(source.inference_source, 'on_device');
    assert.equal(source.receipt_sha256, sha256(invocationReceipt));
    assert.equal(source.provenance_evidence, 'device_signed_receipt');
    // The iOS verification path is not routed without the iOS lane.
    assert.equal((await client.send('/v0/ios-question-verification', { operation: 'question_scope_ready' })).status, 404);
  } finally {
    await service?.close();
    await deleteApp(app);
    await deleteAdminApp(admin);
  }
});
