// iOS and web question lanes on an in-memory store: grants, scopes, runs and
// settlement per lane, lane isolation, deadlines, revocation, route-acceptance
// events and their export, CORS, enrollment quotas and serve configuration.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createAppCheckVerifiers } from '../src/auth.mjs';
import { createAuthority, deviceQuestionLanes, workspacePaths } from '../src/authority.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';
import { loadPolicyCatalog } from '../src/policy-catalog.mjs';
import { createDeviceEnrollment } from '../src/provisioning.mjs';
import { createQuestionEventLog, exportQuestionEvents } from '../src/question-events.mjs';
import { readServeConfig } from '../src/serve.mjs';
import { createWebQuestionVerifier, webReceiptBytes } from '../src/web-receipt.mjs';
import { deviceReceiptBytes } from '../src/device-receipt.mjs';
import { createDeviceQuestionVerification } from '../src/device-question.mjs';
import { androidTextPolicies, asrOnlyVoiceRun, planOnlyRun } from './android-text-fixture.mjs';
import { memoryStore } from './memory-store.mjs';

const ownerId = 'owner-lanes';
const workspaceId = 'workspace-lanes';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const lanePolicies = (flag, tasks, workflow, offset) => tasks.map((task, index) => ({ attempts: 1, cloudAttempts: 1,
  countTokens: true, [flag]: true, id: flag + '-' + workflow + '-' + task, task, digest: String(index + offset).repeat(64), workflow }));
const iosText = lanePolicies('iosQuestion', ['plan', 'explain'], 'text_goal', 1);
const iosVoice = lanePolicies('iosQuestion', ['ptt_asr', 'plan', 'explain'], 'ptt_goal', 3);
const webText = lanePolicies('webQuestion', ['plan', 'explain'], 'text_goal', 6);
const allPolicies = [...iosText, ...iosVoice, ...webText, ...androidTextPolicies];
const original = { sourceId: 'local-excerpt', contentRevision: 1, rowRevision: 1, contentDigest: 'c'.repeat(64),
  tombstoneGeneration: 0, accessEpoch: 1 };

function laneHarness(role, sessionId = role + '-session') {
  const store = memoryStore();
  let now = 1_000;
  const authority = createAuthority({ store, policies: allPolicies, clock: () => now });
  const actor = { ownerId, workspaceId, requesterSessionId: sessionId, requesterId: 'principal-' + role, generation: 1,
    role, explicitRequest: true };
  store.records.set(workspacePaths(ownerId, workspaceId)(deviceQuestionLanes[role].sessions, sessionId),
    { requesterId: actor.requesterId, generation: 1, revoked: false });
  return { store, authority, actor, clock: { get: () => now, set: (value) => { now = value; } } };
}

function events(store) {
  return [...store.records.entries()].filter(([path]) => path.includes('/questionEvents/'))
    .map(([, value]) => value.kind).sort();
}

async function webProvenanceRun(source) {
  const h = laneHarness('web_requester'), runId = 'web-source-' + source;
  const pair = await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},false,['sign','verify']);
  const key = {publicKey:Buffer.from(await crypto.subtle.exportKey('spki',pair.publicKey)).toString('base64url'),
    sign:bytes=>crypto.subtle.sign({name:'ECDSA',hash:'SHA-256'},pair.privateKey,bytes)};
  const paths = workspacePaths(ownerId, workspaceId), sessionPath = paths('webDeviceSessions', h.actor.requesterSessionId);
  h.store.records.set(sessionPath, {...h.store.records.get(sessionPath), publicKey:key.publicKey, firebaseAppId:'synthetic-web-app'});
  const run = await planOnlyRun({authority:h.authority, actor:h.actor, workspaceId, runId, now:h.clock.get,
    policies:webText, sources:[original], reconcile:false});
  const grant = h.store.records.get(paths('webQuestionScopes', runId));
  const values = {ownerId, workspaceId, requesterSessionId:h.actor.requesterSessionId, generation:1, runId,
    scopeDigest:run.read.scopeDigest, effectId:runId + ':invoke', effectSha256:'3'.repeat(64), kind:'invoke_sdk',
    inputSha256:grant.textInputSha256, outcome:'sdk_returned', observedAtMs:h.clock.get(), inferenceSource:source};
  const verifier = createWebQuestionVerifier({store:h.store, appIds:['synthetic-web-app'], clock:h.clock.get});
  async function verify(receipt) {
    const command = {operation:'question_verify_invocation',workspaceId,scopeId:runId,runId,scopeDigest:values.scopeDigest,
      effectId:values.effectId,effectSha256:values.effectSha256,receiptSha256:sha256(receipt)};
    return h.authority.verifyDeviceQuestionOutcome(h.actor,command,binding=>verifier.readObservation(binding,receipt));
  }
  return {...h, key, paths, runId, values, verify};
}

async function signedWebReceipt(key, values) {
  const signature=Buffer.from(await key.sign(webReceiptBytes(values))).toString('base64url');
  return Buffer.from(JSON.stringify({...values,signature})).toString('base64url');
}

for (const source of ['on_device','in_cloud']) test(`web signed ${source} receipt settles matching counts and exports the claimed SDK source`, async () => {
  const h = await webProvenanceRun(source), receipt = await signedWebReceipt(h.key,h.values);
  await h.verify(receipt);
  const reservation = h.store.records.get(h.paths('reservations',[h.runId,h.runId + ':reservation']));
  assert.deepEqual(reservation.outcome,{observedLocal:source==='on_device'?1:0,observedCloud:source==='in_cloud'?1:0,
    verifiedUnused:0,verifiedUnusedCloud:0});
  // The cloud allowance stays conservatively charged; signed provenance does not refund provider capacity.
  assert.equal(h.store.records.get(h.paths('runs',h.runId)).cloudCharged,1);
  const result = await exportQuestionEvents({store:h.store,ownerId,workspaceId,packetId:'synthetic-packet',
    windowStart:new Date(0).toISOString(),windowEnd:new Date(90_000).toISOString()});
  const claimed = result.events.filter(event=>event.inference_source);
  assert.equal(claimed.length,1);
  assert.equal(claimed[0].kind,'claim');
  assert.equal(claimed[0].inference_source,source);
  assert.equal(claimed[0].provenance_evidence,'device_signed_receipt');
  assert.equal(claimed[0].receipt_sha256,sha256(receipt));
  assert.deepEqual(events(h.store),['claim','claim','permit']);
});

test('legacy web receipt remains cloud-only accounting without inventing SDK provenance', async () => {
  const h = await webProvenanceRun('legacy'), {inferenceSource:_source,...values}=h.values;
  const signature=Buffer.from(await h.key.sign(deviceReceiptBytes('memoed-web-question-receipt@1',values))).toString('base64url');
  await h.verify(Buffer.from(JSON.stringify({...values,signature})).toString('base64url'));
  assert.equal(h.store.records.get(h.paths('reservations',[h.runId,h.runId + ':reservation'])).outcome.observedCloud,1);
  const claims=[...h.store.records.values()].filter(record=>record.runId===h.runId&&record.kind==='claim');
  assert.equal(claims.some(record=>record.inferenceSource),false);
});

test('a changed or unknown SDK source cannot produce a verified web outcome', async () => {
  const h=await webProvenanceRun('on_device'), receipt=await signedWebReceipt(h.key,h.values);
  const decoded=JSON.parse(Buffer.from(receipt,'base64url').toString('utf8'));
  const forged=Buffer.from(JSON.stringify({...decoded,inferenceSource:'in_cloud'})).toString('base64url');
  await assert.rejects(h.verify(forged),{code:'question_observation_unverified'});
  await assert.rejects(h.verify(await signedWebReceipt(h.key,{...h.values,inferenceSource:'unknown'})),{code:'question_observation_unverified'});
  assert.equal(h.store.records.get(h.paths('reservations',[h.runId,h.runId + ':reservation'])).outcome,undefined);
});

test('an iOS typed question binds no original, runs, settles and restores its completed snapshot', async () => {
  const { store, authority, actor, clock } = laneHarness('ios_requester');
  const run = await planOnlyRun({ authority, actor, workspaceId, runId: 'ios-text-run', now: clock.get, policies: iosText,
    sources: [] });
  const scope = store.records.get(workspacePaths(ownerId, workspaceId)('scopes', 'ios-text-run'));
  assert.equal(scope.deviceLane, 'ios');
  assert.deepEqual(scope.sourceVersions, []);
  // The grant, effects and evidence live in the iOS lane's own records.
  const paths = workspacePaths(ownerId, workspaceId);
  assert.ok(store.records.get(paths('iosQuestionScopes', 'ios-text-run')));
  assert.equal(store.records.get(paths('androidQuestionScopes', 'ios-text-run')), undefined);
  assert.ok(store.records.get(paths('iosQuestionEffects', ['ios-text-run', 'ios-text-run:invoke'])));
  assert.ok([...store.records.keys()].some((path) => path.startsWith('iosQuestionEvidence/')));
  const settle = { operation: 'settle_question', workspaceId, scopeId: 'ios-text-run', runId: 'ios-text-run',
    scopeDigest: run.read.scopeDigest };
  assert.deepEqual(await authority.execute(actor, settle), { complete: true });
  assert.equal((await authority.execute(actor, run.read)).scopeDigest, run.read.scopeDigest);
  assert.deepEqual(events(store), ['claim', 'claim', 'permit']);
});

test('an iOS voice question runs its transcription step in the iOS lane', async () => {
  const { store, authority, actor, clock } = laneHarness('ios_requester');
  await asrOnlyVoiceRun({ authority, actor, workspaceId, runId: 'ios-voice-run', now: clock.get, policies: iosVoice });
  const paths = workspacePaths(ownerId, workspaceId);
  assert.ok(store.records.get(paths('iosQuestionScopes', 'ios-voice-run')).pttAudioSha256);
  assert.equal(store.records.get(paths('reservations', ['ios-voice-run', 'ios-voice-run:reservation'])).status, 'reconciled');
});

test('a web typed question binds its offered reading and runs in the web lane', async () => {
  const { store, authority, actor, clock } = laneHarness('web_requester');
  const run = await planOnlyRun({ authority, actor, workspaceId, runId: 'web-text-run', now: clock.get, policies: webText,
    sources: [original], deadlineMs: 90_000 });
  assert.equal(store.records.get(workspacePaths(ownerId, workspaceId)('scopes', 'web-text-run')).deviceLane, 'web');
  assert.deepEqual(await authority.execute(actor, { operation: 'settle_question', workspaceId, scopeId: 'web-text-run',
    runId: 'web-text-run', scopeDigest: run.read.scopeDigest }), { complete: true });
});

test('each lane binds only its own sources, workflows, policies, deadlines and grants', async () => {
  const ios = laneHarness('ios_requester');
  const web = laneHarness('web_requester');
  const opening = (runId, policies, extra) => ({ operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
    scopeDigest: 'd'.repeat(64), deadlineMs: 40_000, textInputSha256: sha256(runId), sourceVersions: [],
    policyIds: policies.map(({ id }) => id), ...extra });
  const approve = (h, command) => h.authority.approveDeviceQuestionScope(h.actor, command, () => true);
  // iOS accepts bound originals and legacy empty scopes; every named version is validated.
  await assert.rejects(approve(ios, opening('ios-a', iosText, { sourceVersions: [original,original] })), { code: 'invalid_request' });
  // The web binds at least one original and has no voice lane.
  await assert.rejects(approve(web, opening('web-a', webText)), { code: 'invalid_request' });
  const { textInputSha256: _text, sourceVersions: _sources, ...voice } = opening('web-b', webText);
  await assert.rejects(approve(web, { ...voice, pttAudioSha256: 'a'.repeat(64),
    policyIds: iosVoice.map(({ id }) => id) }), { code: 'invalid_request' });
  // Another lane's policies are refused.
  await assert.rejects(approve(ios, opening('ios-b', androidTextPolicies)), { code: 'policy_denied' });
  await assert.rejects(approve(ios, opening('ios-c', webText)), { code: 'policy_denied' });
  await assert.rejects(approve(web, opening('web-c', iosText, { sourceVersions: [original] })), { code: 'policy_denied' });
  // Deadlines: the iPhone question window 95 s (90 s plus clock tolerance), the web goal window 95 s.
  assert.equal((await approve(ios, opening('ios-d', iosText, { deadlineMs: 1_000 + 90_000 }))).verified, true);
  await assert.rejects(approve(ios, opening('ios-h', iosText, { deadlineMs: 1_000 + 96_000 })), { code: 'expired' });
  await assert.rejects(approve(ios, opening('ios-i', iosText, { deadlineMs: 1_000 + 95_001 })), { code: 'expired' });
  assert.equal((await approve(ios, opening('ios-e', iosText, { deadlineMs: 1_000 + 95_000 }))).verified, true);
  // Android keeps its 50 s window (45 s app window plus clock tolerance).
  const android = laneHarness('android_requester');
  const androidOpening = (runId, deadlineMs) => opening(runId, androidTextPolicies, { sourceVersions: [original], deadlineMs });
  assert.equal((await approve(android, androidOpening('android-a', 1_000 + 50_000))).verified, true);
  await assert.rejects(approve(android, androidOpening('android-b', 1_000 + 50_001)), { code: 'expired' });
  await assert.rejects(approve(android, androidOpening('android-c', 1_000 + 90_000)), { code: 'expired' });
  assert.equal((await approve(web, opening('web-d', webText, { sourceVersions: [original], deadlineMs: 1_000 + 95_000 }))).verified, true);
  await assert.rejects(approve(web, opening('web-e', webText, { sourceVersions: [original], deadlineMs: 1_000 + 95_001 })),
    { code: 'expired' });
  // The Android entry points refuse other lanes; the shared ones refuse unknown roles.
  await assert.rejects(ios.authority.approveAndroidQuestionScope(ios.actor, opening('ios-f', iosText), () => true),
    { code: 'authority_denied' });
  await assert.rejects(ios.authority.approveDeviceQuestionScope({ ...ios.actor, role: 'requester' }, opening('ios-g', iosText),
    () => true), { code: 'authority_denied' });
  // A session of one lane cannot use another lane's grant, and a plain requester cannot register a lane policy.
  const register = { operation: 'register_scope', workspaceId, scopeId: 'ios-e', scopeDigest: 'd'.repeat(64), sourceRevision: 1,
    sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds: iosText.map(({ id }) => id),
    textInputSha256: sha256('ios-e') };
  ios.store.records.set(workspacePaths(ownerId, workspaceId)('webDeviceSessions', 'web-on-ios'),
    { requesterId: ios.actor.requesterId, generation: 1, revoked: false });
  await assert.rejects(ios.authority.execute({ ...ios.actor, role: 'web_requester', requesterSessionId: 'web-on-ios' }, register),
    { code: 'authority_denied' });
  await assert.rejects(ios.authority.execute({ ownerId, requesterId: ios.actor.requesterId }, register), { code: 'authority_denied' });
  assert.equal((await ios.authority.execute(ios.actor, register)).scopeDigest, 'd'.repeat(64));
});

test('an iOS revocation is recorded once and stops later claims', async () => {
  const { store, authority, actor, clock } = laneHarness('ios_requester');
  const run = await planOnlyRun({ authority, actor, workspaceId, runId: 'ios-revoked', now: clock.get, policies: iosText,
    sources: [], reconcile: false });
  const revoke = { operation: 'revoke', workspaceId, scopeId: 'ios-revoked', runId: 'ios-revoked', idempotencyKey: sha256('revoke') };
  assert.equal((await authority.execute(actor, revoke)).revoked, true);
  assert.equal((await authority.execute(actor, revoke)).revoked, true);
  assert.deepEqual(events(store), ['claim', 'claim', 'permit', 'revoke']);
  const snapshot = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: 'ios-revoked', runId: 'ios-revoked' });
  assert.equal(snapshot.cloudAi, false);
  await assert.rejects(authority.execute(actor, { operation: 'settle_question', workspaceId, scopeId: 'ios-revoked',
    runId: 'ios-revoked', scopeDigest: run.read.scopeDigest }), { code: 'stale_authority' });
});

test('policies belong to one device lane and the catalog accepts the iOS and web flags', () => {
  const base = { id: 'p', digest: 'a'.repeat(64), attempts: 1, cloudAttempts: 1, countTokens: true };
  const make = (policy) => () => createAuthority({ store: {}, policies: [{ ...base, ...policy }] });
  assert.throws(make({ workflow: 'text_goal', task: 'plan', iosQuestion: true, androidQuestion: true }), { code: 'policy_denied' });
  assert.throws(make({ workflow: 'ptt_goal', task: 'ptt_asr', webQuestion: true }), { code: 'policy_denied' });
  assert.throws(make({ workflow: 'text_goal', task: 'plan', webQuestion: true, countTokens: false }), { code: 'policy_denied' });
  make({ workflow: 'ptt_goal', task: 'ptt_asr', iosQuestion: true })();
  const directory = mkdtempSync(join(tmpdir(), 'memoed-lanes-'));
  try {
    const text = JSON.stringify({ schemaVersion: 1, policies: [...iosText, ...webText] });
    const file = join(directory, 'policies.json');
    writeFileSync(file, text);
    assert.equal(loadPolicyCatalog({ file, sha256: sha256(text) }).policies.length, 4);
    const invalid = JSON.stringify({ schemaVersion: 1, policies: [{ ...iosText[0], iosQuestion: 'yes' }] });
    writeFileSync(file, invalid);
    assert.throws(() => loadPolicyCatalog({ file, sha256: sha256(invalid) }), { reason: 'policy_fields' });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('App Check binds iOS and web tokens to the enrolled app of that platform', async () => {
  const ios = '1:111:ios:abc123';
  const web = '1:111:web:def456';
  const appCheck = { verifyToken: async (token) => ({ appId: token, token: { app_id: token, sub: token } }) };
  const { verifyIosAppCheck, verifyWebAppCheck } = createAppCheckVerifiers({ appCheck, appIds: [ios, web] });
  assert.equal(await verifyIosAppCheck(ios, { firebaseAppId: ios }), true);
  assert.equal(await verifyIosAppCheck(web, { firebaseAppId: web }), false);
  assert.equal(await verifyIosAppCheck(ios, { firebaseAppId: '1:111:ios:other' }), false);
  assert.equal(await verifyWebAppCheck(web, { firebaseAppId: web }), true);
  assert.equal(await verifyWebAppCheck(ios, { firebaseAppId: ios }), false);
});

test('iOS and web enrollment is capped per account and lane', async () => {
  const store = memoryStore();
  const verifyEnrollment = ({ sessionId }) => ({ evidenceId: 'evidence-' + sessionId, expiresAtMs: 50_000 });
  const enroll = createDeviceEnrollment({ store, verifyEnrollment, clock: () => 1_000, role: 'web_requester', maxSessionsPerOwner: 2 });
  const key = async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    return Buffer.from(await crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64url');
  };
  const selection = async (sessionId, workspace = workspaceId) => ({ workspaceId: workspace, sessionId,
    firebaseAppId: '1:111:web:abc', publicKey: await key(), enrollmentProof: 'synthetic' });
  await enroll({ ownerId }, await selection('web-1'));
  await enroll({ ownerId }, await selection('web-2', 'other-workspace'));
  await assert.rejects(enroll({ ownerId }, await selection('web-3')), { code: 'device_quota_exceeded' });
  await enroll({ ownerId: 'another-owner' }, await selection('web-3'));
  await assert.rejects(enroll({ ownerId }, { ...await selection('web-4'), firebaseAppId: '1:111:ios:abc' }), { code: 'provisioning_denied' });
  assert.equal(store.records.get(workspacePaths(ownerId, workspaceId)('webDeviceSessions', 'web-1')).enrolledAtMs, 1_000);
});

async function httpService({ actor, authenticateError, webOrigins = ['https://memoed-app-20261125.web.app',
  'https://memoed-app-20261125.firebaseapp.com'], web = true, limiter } = {}) {
  const store = memoryStore();
  const authority = createAuthority({ store, policies: allPolicies, clock: () => 1_000 });
  const questionEvents = createQuestionEventLog({ store, clock: () => 1_795_000_000_000, limiter });
  const verifier = { approveScope: () => true, readObservation: () => null, observationLimits: {} };
  const server = createAuthorityHttpServer({ authority, questionEvents,
    authenticate: async () => { if (authenticateError) throw authenticateError; return actor; },
    authenticateOwner: async () => ({ ownerId }),
    ...(web ? { webQuestionVerification: verifier, webOrigins } : {}) });
  const origin = await server.listen();
  return { store, origin, close: () => server.close() };
}

test('CORS answers only the listed web origins on the two web paths and leaves app requests unchanged', async () => {
  const actor = { ownerId, workspaceId, role: 'web_requester', requesterSessionId: 's', requesterId: 'r', generation: 1 };
  const service = await httpService({ actor });
  try {
    const allowed = 'https://memoed-app-20261125.web.app';
    for (const path of ['/v0/authority', '/v0/web-question-verification']) {
      const preflight = await fetch(service.origin + path, { method: 'OPTIONS', headers: { origin: allowed,
        'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' } });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), allowed);
      assert.equal(preflight.headers.get('vary'), 'Origin');
      assert.equal(preflight.headers.get('access-control-allow-methods'), 'POST');
      assert.equal(preflight.headers.get('access-control-allow-headers'),
        'authorization, content-type, x-firebase-appcheck, x-memoed-requester-proof');
      assert.equal(preflight.headers.get('access-control-max-age'), '600');
      assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
      const foreign = await fetch(service.origin + path, { method: 'OPTIONS', headers: { origin: 'https://memoed-app-20261125.web.app.evil.test' } });
      assert.equal(foreign.status, 204);
      assert.equal(foreign.headers.get('access-control-allow-origin'), null);
    }
    const post = (origin) => fetch(service.origin + '/v0/authority', { method: 'POST', headers: { 'content-type': 'application/json',
      ...(origin ? { origin } : {}) }, body: JSON.stringify({ operation: 'snapshot', workspaceId, scopeId: 'missing', runId: 'missing' }) });
    const listed = await post('https://memoed-app-20261125.firebaseapp.com');
    assert.equal(listed.headers.get('access-control-allow-origin'), 'https://memoed-app-20261125.firebaseapp.com');
    assert.equal((await listed.json()).error, 'authority_denied');
    const app = await post();
    assert.equal(app.headers.get('access-control-allow-origin'), null);
    assert.equal(app.headers.get('vary'), null);
    await app.json();
    const other = await post('http://memoed-app-20261125.web.app');
    assert.equal(other.headers.get('access-control-allow-origin'), null);
    await other.json();
    // Other paths never answer cross-origin, and the iOS path is not routed without its lane.
    const android = await fetch(service.origin + '/v0/android-question-verification', { method: 'OPTIONS', headers: { origin: allowed } });
    assert.equal(android.status, 405);
    assert.equal(android.headers.get('access-control-allow-origin'), null);
    await android.json();
    const iosPath = await fetch(service.origin + '/v0/ios-question-verification', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(iosPath.status, 404);
    await iosPath.json();
  } finally { await service.close(); }
  const closed = await httpService({ actor, web: false });
  try {
    const preflight = await fetch(closed.origin + '/v0/authority', { method: 'OPTIONS', headers: { origin: 'https://memoed-app-20261125.web.app' } });
    assert.equal(preflight.status, 405);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
    await preflight.json();
    const webPath = await fetch(closed.origin + '/v0/web-question-verification', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(webPath.status, 404);
    await webPath.json();
  } finally { await closed.close(); }
  assert.throws(() => createAuthorityHttpServer({ authority: { execute() {} }, authenticate() {},
    webQuestionVerification: {}, webOrigins: ['https://*.web.app'] }), { message: 'invalid_authority_service' });
  assert.throws(() => createAuthorityHttpServer({ authority: { execute() {} }, authenticate() {},
    webOrigins: ['https://memoed-app-20261125.web.app'] }), { message: 'invalid_authority_service' });
});

test('refused device runs are recorded as deny or reject under the verified account and exported', async () => {
  const actor = { ownerId, workspaceId, role: 'ios_requester', requesterSessionId: 's', requesterId: 'r', generation: 1 };
  const send = (origin, body, path = '/v0/authority') => fetch(origin + path, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((response) => response.json());
  const denied = await httpService({ actor });
  try {
    assert.equal((await send(denied.origin, { operation: 'snapshot', workspaceId, scopeId: 'run-denied-0001',
      runId: 'run-denied-0001' })).error, 'authority_denied');
    // Without a run there is nothing to attribute.
    assert.equal((await send(denied.origin, { operation: 'snapshot', workspaceId, scopeId: 'x/y' })).error, 'authority_denied');
    const exported = await exportQuestionEvents({ store: denied.store, ownerId, workspaceId, packetId: 'packet-1',
      windowStart: '2026-11-18T00:00:00.000Z', windowEnd: '2026-11-19T00:00:00.000Z' });
    assert.deepEqual(exported, { schema: 'memoed-authority-export/v1', packet_id: 'packet-1',
      window_start: '2026-11-18T00:00:00.000Z', window_end: '2026-11-19T00:00:00.000Z',
      events: [{ run_id: 'run-denied-0001', kind: 'deny', at: new Date(1_795_000_000_000).toISOString() }] });
  } finally { await denied.close(); }
  const rejected = await httpService({ authenticateError: Object.assign(new Error('authority_denied'),
    { code: 'authority_denied', ownerId }) });
  try {
    assert.equal((await send(rejected.origin, { operation: 'question_verify_invocation', workspaceId, scopeId: 'run-rejected-01',
      runId: 'run-rejected-01', scopeDigest: 'a'.repeat(64), effectId: 'e', effectSha256: 'b'.repeat(64),
      receiptSha256: 'c'.repeat(64) }, '/v0/web-question-verification')).error, 'authority_denied');
    const exported = await exportQuestionEvents({ store: rejected.store, ownerId, workspaceId, packetId: 'p',
      windowStart: '2026-11-18T00:00:00Z', windowEnd: '2026-11-19T00:00:00Z' });
    assert.deepEqual(exported.events.map(({ run_id, kind }) => [run_id, kind]), [['run-rejected-01', 'reject']]);
    // Outside the window nothing is exported; malformed windows are refused.
    assert.equal((await exportQuestionEvents({ store: rejected.store, ownerId, workspaceId, packetId: 'p',
      windowStart: '2026-11-19T00:00:00Z', windowEnd: '2026-11-20T00:00:00Z' })).events.length, 0);
    await assert.rejects(exportQuestionEvents({ store: rejected.store, ownerId, workspaceId, packetId: 'p',
      windowStart: '2026-11-20', windowEnd: '2026-11-19T00:00:00Z' }), { code: 'invalid_export_request' });
  } finally { await rejected.close(); }
  // An authentication failure without a verified account records nothing; the per-account limit drops floods.
  let taken = 0;
  const limited = await httpService({ authenticateError: Object.assign(new Error('authority_denied'), { code: 'authority_denied', ownerId }),
    limiter: { take() { if (++taken > 2) throw Object.assign(new Error('rate_limited'), { code: 'rate_limited' }); } } });
  try {
    for (let index = 0; index < 4; index++) {
      await send(limited.origin, { operation: 'snapshot', workspaceId, scopeId: 'run-flood-0001', runId: 'run-flood-0001' });
    }
    assert.equal([...limited.store.records.keys()].filter((path) => path.includes('/questionEvents/')).length, 2);
  } finally { await limited.close(); }
  const anonymous = await httpService({ authenticateError: Object.assign(new Error('authentication_required'),
    { code: 'authentication_required' }) });
  try {
    await send(anonymous.origin, { operation: 'snapshot', workspaceId, scopeId: 'run-anon-00001', runId: 'run-anon-00001' });
    assert.equal([...anonymous.store.records.keys()].filter((path) => path.includes('/questionEvents/')).length, 0);
  } finally { await anonymous.close(); }
});

test('serve configuration enables the iOS and web lanes only when named and refuses malformed lane settings', () => {
  const directory = mkdtempSync(join(tmpdir(), 'memoed-lane-serve-'));
  try {
    const env = (overrides = {}) => ({
      MEMOED_AUTHORITY_HOST: '127.0.0.1', MEMOED_AUTHORITY_PORT: '2630', MEMOED_FIREBASE_PROJECT_ID: 'memoed-synthetic-test',
      GOOGLE_APPLICATION_CREDENTIALS: join(directory, 'sa.json'),
      MEMOED_APP_CHECK_APP_IDS: '1:111:web:abc123,1:111:android:def456,1:111:ios:fed789',
      MEMOED_POLICY_CATALOG_FILE: join(directory, 'p.json'), MEMOED_POLICY_CATALOG_SHA256: 'a'.repeat(64),
      MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=1:111:android:def456=' + 'ab'.repeat(32),
      MEMOED_SYNC_ORIGINALS_DIR: join(directory, 'originals'), ...overrides,
    });
    const plain = readServeConfig(env());
    assert.equal(Object.hasOwn(plain, 'ios'), false);
    assert.equal(Object.hasOwn(plain, 'web'), false);
    const lanes = readServeConfig(env({ MEMOED_IOS_APPS: '1:111:ios:fed789', MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT: '1',
      MEMOED_WEB_APPS: '1:111:web:abc123',
      MEMOED_WEB_ORIGINS: 'https://memoed-app-20261125.web.app,https://memoed-app-20261125.firebaseapp.com' }));
    assert.deepEqual(lanes.ios, { appIds: ['1:111:ios:fed789'], allowDebugEnrollment: true });
    assert.deepEqual(lanes.web, { appIds: ['1:111:web:abc123'],
      origins: ['https://memoed-app-20261125.web.app', 'https://memoed-app-20261125.firebaseapp.com'] });
    const refuse = (overrides, field) => assert.throws(() => readServeConfig(env(overrides)), { field }, field);
    refuse({ MEMOED_IOS_APPS: '1:111:ios:999999' }, 'MEMOED_IOS_APPS'); // not registered for App Check
    refuse({ MEMOED_IOS_APPS: '1:111:web:abc123' }, 'MEMOED_IOS_APPS'); // another platform
    refuse({ MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT: '1' }, 'MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT');
    refuse({ MEMOED_IOS_APPS: '1:111:ios:fed789', MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT: 'yes' }, 'MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT');
    refuse({ MEMOED_WEB_APPS: '1:111:web:abc123' }, 'MEMOED_WEB_ORIGINS');
    refuse({ MEMOED_WEB_ORIGINS: 'https://memoed-app-20261125.web.app' }, 'MEMOED_WEB_APPS');
    for (const origins of ['http://memoed-app-20261125.web.app', 'https://memoed-app-20261125.web.app/', '*', 'https://*.web.app',
      'https://memoed-app-20261125.web.app,https://memoed-app-20261125.web.app']) {
      refuse({ MEMOED_WEB_APPS: '1:111:web:abc123', MEMOED_WEB_ORIGINS: origins }, 'MEMOED_WEB_ORIGINS');
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('iOS and web steps accept the clients\' explicit null query and media digests; Android keeps refusing them', async () => {
  for (const [role, policies, sources] of [['ios_requester', iosText, []], ['web_requester', webText, [original]],
    ['android_requester', androidTextPolicies, [original]]]) {
    const { authority, actor } = laneHarness(role);
    const runId = role + '-nulls';
    const textInputSha256 = sha256(runId);
    const scopeDigest = 'd'.repeat(64);
    const policyIds = policies.map(({ id }) => id);
    await authority.approveDeviceQuestionScope(actor, { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
      scopeDigest, deadlineMs: 40_000, textInputSha256, sourceVersions: sources, policyIds }, () => true);
    await authority.execute(actor, { operation: 'register_scope', workspaceId, scopeId: runId, runId, scopeDigest, sourceRevision: 1,
      sourceVersions: sources, cloudAi: true, sync: false, share: false, policyIds, textInputSha256 });
    const lease = await authority.execute(actor, { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
      requestKey: runId, workflow: 'text_goal', deadlineMs: 40_000 });
    const current = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: runId, runId });
    const plan = policies.find(({ task }) => task === 'plan');
    const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId, effectId: runId + ':m',
      stepIndex: 0, leaseGeneration: lease.generation, scopeDigest, epoch: current.epoch, sourceRevision: 1,
      serverSequence: current.serverSequence, payloadSha256: '1'.repeat(64), policyDigest: plan.digest, deadlineMs: 40_000,
      queryDigest: null };
    const claim = authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256(runId + ':m'), effectSha256: 'b'.repeat(64), mediaSha256: null, textInputSha256, binding,
      sourceVersions: sources, policyId: plan.id });
    if (role === 'android_requester') {
      await assert.rejects(claim, { code: 'invalid_request' });
      continue;
    }
    assert.equal((await claim).dispatch, true);
    const { queryDigest: _query, ...withoutQuery } = binding;
    await assert.rejects(authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
      idempotencyKey: sha256(runId + ':x'), effectSha256: 'c'.repeat(64), textInputSha256,
      binding: { ...withoutQuery, effectId: runId + ':x', queryDigest: 'not-a-digest' }, sourceVersions: sources, policyId: plan.id }),
    { code: 'invalid_request' });
  }
});

// A collected image is a Capture analysis, never a voice/text question grant.
for (const role of ['android_requester', 'ios_requester']) test(`${role} Capture grants bind the selected image, exact tasks and lease before dispatch`, async () => {
  const lane = deviceQuestionLanes[role];
  const store = memoryStore(), now = 10_000;
  const policies = lanePolicies(lane.policyFlag, ['vision'], 'capture', 1)
    .map(policy => ({...policy, capturePolicyId:lane.platform+'-capture-v1'}));
  const authority = createAuthority({store, policies, clock:()=>now});
  const actor = {ownerId, workspaceId, requesterSessionId:'android-capture-session', requesterId:'android-capture-device',
    generation:1, role, explicitRequest:true};
  const paths = workspacePaths(ownerId, workspaceId), runId='selected-photo-analysis';
  store.records.set(paths(lane.sessions,actor.requesterSessionId),
    {requesterId:actor.requesterId,generation:1,revoked:false});
  const media = {contextRef:runId,clockDomain:'android-analysis-uptime',acquisitionStartMs:1000,acquisitionEndMs:1001,
    audioSegments:[],frames:[{id:'selected-photo',sha256:'a'.repeat(64),mimeType:'image/png',
      acquiredStartMs:1000,acquiredEndMs:1000,serializedBytes:512}]};
  const canonical = value => value===null||typeof value!=='object' ? JSON.stringify(value)
    : Array.isArray(value) ? '['+value.map(canonical).join(',')+']'
      : '{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
  const mediaSha256=sha256(canonical(media)),scopeDigest='b'.repeat(64),deadlineMs=now+120_000;
  const opening={operation:'capture_scope_ready',workspaceId,scopeId:runId,runId,scopeDigest,deadlineMs,
    policyIds:policies.map(policy=>policy.id),media};
  let approved;
  await createDeviceQuestionVerification({authority, role, verification:{
    approveScope:async binding=>{approved=binding;return true;},readObservation:async()=>null}})(actor,opening);
  assert.equal(approved.captureMediaSha256,mediaSha256);
  assert.equal(approved.workflow,'capture');
  await assert.rejects(authority.approveDeviceQuestionScope({...actor,role:'web_requester'},opening,async()=>true),
    {code:'authority_denied'});
  const registration={operation:'register_scope',workspaceId,scopeId:runId,scopeDigest,sourceRevision:1,
    sourceVersions:[],cloudAi:true,sync:false,share:false,policyIds:opening.policyIds,captureMediaSha256:mediaSha256};
  await assert.rejects(authority.execute(actor,{...registration,captureMediaSha256:'c'.repeat(64)}),{code:'authority_denied'});
  await authority.execute(actor,registration);
  const capture=store.records.get(paths('capture_grants',runId));
  assert.equal(capture.publicGrant.attempts,1);
  assert.equal(capture.publicGrant.contextSetId,runId);
  assert.deepEqual(capture.images,[{memberId:'selected-photo',kind:'image',sha256:'a'.repeat(64)}]);
  const lease={operation:'acquire_lease',workspaceId,scopeId:runId,runId,goalId:runId,requestKey:runId,
    workflow:'capture',grantId:runId,audioChunks:0,includeVision:true,analysisOnly:true,deadlineMs};
  await assert.rejects(authority.execute(actor,{...lease,workflow:'ptt_goal'}),{code:'authority_denied'});
  await assert.rejects(authority.execute(actor,{...lease,includeVision:false}),{code:'authority_denied'});
  await assert.rejects(authority.execute(actor,{...lease,analysisOnly:false}),{code:'authority_denied'});
  const granted=await authority.execute(actor,lease);
  assert.equal(granted.deadlineMs,deadlineMs);
  assert.equal(store.records.get(paths('runs',runId)).maxAttempts,1);
  assert.deepEqual(store.records.get(paths('runs',runId)).steps,['vision']);
  const current=await authority.execute(actor,{operation:'snapshot',workspaceId,scopeId:runId,runId});
  const policy=policies.find(policy=>policy.task==='vision');
  const binding={workspaceId,scopeId:runId,requestKey:runId,requesterId:actor.requesterId,runId,
    effectId:runId+':measure',stepIndex:0,leaseGeneration:granted.generation,epoch:current.epoch,
    sourceRevision:1,serverSequence:current.serverSequence,deadlineMs,scopeDigest,
    policyDigest:policy.digest,payloadSha256:'d'.repeat(64)};
  const measurement={operation:'claim_measurement',workspaceId,scopeId:runId,binding,sourceVersions:[],
    idempotencyKey:'capture-measure',effectSha256:'e'.repeat(64),policyId:policy.id,
    capture:{grantId:runId,mediaSha256,members:capture.images,manifest:media}};
  const foreign={...media,frames:[{...media.frames[0],sha256:'f'.repeat(64)}]};
  await assert.rejects(authority.execute(actor,{...measurement,capture:{...measurement.capture,
    manifest:foreign,mediaSha256:sha256(canonical(foreign))}}),{code:'capture_binding_mismatch'});
  assert.equal(store.records.get(paths('measurements',[runId,0])),undefined);
  assert.equal((await authority.execute(actor,measurement)).dispatch,true);
  assert.equal((await authority.execute(actor,measurement)).dispatch,false);
});

test('Android saved audio approves two immutable chunks but each measurement binds only its selected chunk', async () => {
  const store=memoryStore(),now=10_000,runId='saved-audio-analysis',scopeDigest='b'.repeat(64),deadlineMs=now+120_000;
  const policies=lanePolicies('androidQuestion',['capture_asr'],'capture',1)
    .map(policy=>({...policy,capturePolicyId:'android-capture-v1'}));
  const authority=createAuthority({store,policies,clock:()=>now}),paths=workspacePaths(ownerId,workspaceId);
  const actor={ownerId,workspaceId,requesterSessionId:'saved-audio-session',requesterId:'saved-audio-device',
    generation:1,role:'android_requester',explicitRequest:true};
  store.records.set(paths('androidDeviceSessions',actor.requesterSessionId),
    {requesterId:actor.requesterId,generation:1,revoked:false});
  const media={contextRef:runId,clockDomain:'original-pcm-samples',acquisitionStartMs:0,acquisitionEndMs:10_001,
    audioSegments:[{id:'audio-0',sha256:'a'.repeat(64),mimeType:'audio/wav',startMs:0,endMs:10_000,serializedBytes:320_044},
      {id:'audio-1',sha256:'c'.repeat(64),mimeType:'audio/wav',startMs:10_000,endMs:10_001,serializedBytes:46}],frames:[]};
  const canonical=value=>value===null||typeof value!=='object'?JSON.stringify(value):Array.isArray(value)
    ?'['+value.map(canonical).join(',')+']':'{'+Object.keys(value).sort().map(key=>JSON.stringify(key)+':'+canonical(value[key])).join(',')+'}';
  await authority.approveDeviceQuestionScope(actor,{operation:'capture_scope_ready',workspaceId,scopeId:runId,runId,
    scopeDigest,deadlineMs,policyIds:policies.map(policy=>policy.id),media},async()=>true);
  await authority.execute(actor,{operation:'register_scope',workspaceId,scopeId:runId,scopeDigest,sourceRevision:1,
    sourceVersions:[],cloudAi:true,sync:false,share:false,policyIds:policies.map(policy=>policy.id),captureMediaSha256:sha256(canonical(media))});
  const lease=await authority.execute(actor,{operation:'acquire_lease',workspaceId,scopeId:runId,runId,goalId:runId,
    requestKey:runId,workflow:'capture',grantId:runId,audioChunks:2,includeVision:false,analysisOnly:true,deadlineMs});
  assert.deepEqual(store.records.get(paths('runs',runId)).steps,['capture_asr','capture_asr']);
  assert.equal(store.records.get(paths('runs',runId)).maxAttempts,2);
  const grant=store.records.get(paths('capture_grants',runId));
  assert.deepEqual(grant.audio.map(member=>member.memberId),['audio-0','audio-1']);
  const current=await authority.execute(actor,{operation:'snapshot',workspaceId,scopeId:runId,runId});
  const selected={...media,audioSegments:[media.audioSegments[0]]};
  const binding={workspaceId,scopeId:runId,requestKey:runId,requesterId:actor.requesterId,runId,effectId:runId+':measure',
    stepIndex:0,leaseGeneration:lease.generation,epoch:current.epoch,sourceRevision:1,serverSequence:current.serverSequence,
    deadlineMs,scopeDigest,policyDigest:policies[0].digest,payloadSha256:'d'.repeat(64)};
  const measurement={operation:'claim_measurement',workspaceId,scopeId:runId,binding,sourceVersions:[],
    idempotencyKey:'saved-audio-measure',effectSha256:'e'.repeat(64),policyId:policies[0].id,
    capture:{grantId:runId,mediaSha256:sha256(canonical(selected)),members:[grant.audio[0]],manifest:selected}};
  await assert.rejects(authority.execute(actor,{...measurement,capture:{...measurement.capture,
    manifest:media,mediaSha256:sha256(canonical(media)),members:grant.audio}}),{code:'capture_binding_mismatch'});
  const foreign={...media,audioSegments:[media.audioSegments[1]]};
  await assert.rejects(authority.execute(actor,{...measurement,capture:{...measurement.capture,
    manifest:foreign,mediaSha256:sha256(canonical(foreign)),members:[grant.audio[1]]}}),{code:'capture_binding_mismatch'});
  assert.equal((await authority.execute(actor,measurement)).dispatch,true);
});

test('iOS text questions bind consented originals through their existing lane', async () => {
  const h=laneHarness('ios_requester');
  await planOnlyRun({authority:h.authority,actor:h.actor,workspaceId,runId:'ios-bound-original',
    now:h.clock.get,policies:iosText,sources:[original],reconcile:false});
  assert.deepEqual(h.store.records.get(workspacePaths(ownerId,workspaceId)('iosQuestionScopes','ios-bound-original')).sourceVersions,[original]);
});
