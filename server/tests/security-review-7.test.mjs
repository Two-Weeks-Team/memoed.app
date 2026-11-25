// Regression tests for the seventh server security review (#188: I-1, I-2, M-1..M-5)
// and the production findings on Spark (no Firestore TTL) and the nginx default server.
// Synthetic data only; no Google endpoint is called.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createAuthority, deviceQuestionLanes, workspacePaths } from '../src/authority.mjs';
import { createPairProofStore } from '../src/device-proof.mjs';
import { createIosEnrollment, iosEnrollmentBytes } from '../src/ios-enrollment.mjs';
import { createIosQuestionVerifier } from '../src/ios-receipt.mjs';
import { createRateLimiter, limitOwnerRoute } from '../src/limits.mjs';
import { deviceLaneRoutes, iosDebugSessionLifetimeMs } from '../src/main.mjs';
import { retentionCollections, sweepRetention } from '../src/maintenance.mjs';
import { createDeviceEnrollment, enrollmentLanes } from '../src/provisioning.mjs';
import { createQuestionEventLog } from '../src/question-events.mjs';
import { readServeConfig } from '../src/serve.mjs';
import { parseSessionArguments, resetDeviceQuota, revokeDeviceSession } from '../src/device-sessions.mjs';
import { planOnlyRun } from './android-text-fixture.mjs';
import { memoryStore } from './memory-store.mjs';

const iosApp = '1:111:ios:abc123';
const workspaceId = 'workspace-r7';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const encode = (bytes) => Buffer.from(bytes).toString('base64url');
const p256 = { name: 'ECDSA', namedCurve: 'P-256' };
const day = 86_400_000;

async function iosHarness({ now = 10 * day, allowedUids, dailyChallengeMax, globalLimiter, allowDebugEnrollment = true,
  store = memoryStore() } = {}) {
  const clock = { now };
  const enrollment = createIosEnrollment({ store, appIds: [iosApp], clock: () => clock.now, allowDebugEnrollment,
    ...(allowedUids ? { allowedUids } : {}), ...(dailyChallengeMax ? { dailyChallengeMax } : {}),
    ...(globalLimiter ? { globalLimiter } : {}) });
  const enroll = createDeviceEnrollment({ store, verifyEnrollment: enrollment.verifyEnrollment, clock: () => clock.now,
    role: 'ios_requester', maxSessionsPerOwner: 2, sessionLifetimeMs: iosDebugSessionLifetimeMs });
  async function enrollDevice(ownerId, sessionId) {
    const key = await crypto.subtle.generateKey(p256, true, ['sign', 'verify']);
    const publicKey = encode(await crypto.subtle.exportKey('spki', key.publicKey));
    const { challenge } = await enrollment.issueChallenge({ ownerId }, { operation: 'issue_ios_enrollment_challenge', workspaceId,
      sessionId });
    const keySignature = encode(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey,
      iosEnrollmentBytes({ ownerId, workspaceId, sessionId, firebaseAppId: iosApp, publicKey, challenge, stage: 'debug' })));
    const result = await enroll({ ownerId }, { workspaceId, sessionId, firebaseAppId: iosApp, publicKey,
      enrollmentProof: encode(JSON.stringify({ stage: 'debug', challenge, keySignature })) });
    return { ...result, key, publicKey };
  }
  return { store, clock, enrollment, enroll, enrollDevice };
}

// ---------------------------------------------------------------- I-1 iOS debug enrollment bounds

test('I-1 iOS enrollment challenges have a server-wide daily budget kept in Firestore and an in-process rate', async () => {
  const store = memoryStore();
  const h = await iosHarness({ store, dailyChallengeMax: 3 });
  for (const owner of ['anon-1', 'anon-2', 'anon-3']) {
    await h.enrollment.issueChallenge({ ownerId: owner }, { operation: 'issue_ios_enrollment_challenge', workspaceId, sessionId: 's' });
  }
  const ask = (enrollment, ownerId) => enrollment.issueChallenge({ ownerId },
    { operation: 'issue_ios_enrollment_challenge', workspaceId, sessionId: 's' });
  await assert.rejects(ask(h.enrollment, 'anon-4'), { code: 'rate_limited' });
  // A restarted process sees the same budget.
  const restarted = await iosHarness({ store, dailyChallengeMax: 3 });
  await assert.rejects(ask(restarted.enrollment, 'anon-5'), { code: 'rate_limited' });
  restarted.clock.now += day;
  await ask(restarted.enrollment, 'anon-5');
  const budget = [...store.records.entries()].filter(([path]) => path.startsWith('deviceEnrollmentBudget/'));
  assert.equal(budget.length, 2);
  assert.ok(budget.every(([, value]) => Number.isSafeInteger(value.deleteAfterMs)));
  let taken = 0;
  const limited = await iosHarness({ globalLimiter: { take() { if (++taken > 1) throw Object.assign(new Error('rate_limited'),
    { code: 'rate_limited' }); } } });
  await ask(limited.enrollment, 'anon-1');
  await assert.rejects(ask(limited.enrollment, 'anon-2'), { code: 'rate_limited' });
});

test('I-1 debug sessions expire after 14 days with their key and principal records, and stop proofs, grants and receipts', async () => {
  const h = await iosHarness();
  const device = await h.enrollDevice('anon-life', 'ios-life');
  const paths = workspacePaths('anon-life', workspaceId);
  const session = h.store.records.get(paths('iosDeviceSessions', 'ios-life'));
  assert.equal(iosDebugSessionLifetimeMs, 14 * day);
  assert.equal(session.expiresAtMs, h.clock.now + 14 * day);
  assert.equal(session.deleteAfterMs, session.expiresAtMs);
  assert.equal(h.store.records.get(paths('deviceKeys', device.publicKey)).deleteAfterMs, session.expiresAtMs);
  assert.equal(h.store.records.get(paths('requesterPrincipals', device.requesterId)).deleteAfterMs, session.expiresAtMs);
  const proofs = createPairProofStore({ store: h.store, clock: () => h.clock.now });
  await proofs.challenge({ ownerId: 'anon-life', workspaceId, sessionId: 'ios-life', role: 'ios_requester' });
  const verifier = createIosQuestionVerifier({ store: h.store, appIds: [iosApp], clock: () => h.clock.now, allowDebugEnrollment: true });
  const binding = { ownerId: 'anon-life', workspaceId, requesterSessionId: 'ios-life', requesterId: device.requesterId, generation: 1,
    runId: 'run', textInputSha256: 'a'.repeat(64), policyIds: ['p'], policyDigests: ['d'], deadlineMs: h.clock.now + 14 * day + 10_000 };
  assert.equal(await verifier.approveScope(binding), true);
  h.clock.now = session.expiresAtMs;
  await assert.rejects(proofs.challenge({ ownerId: 'anon-life', workspaceId, sessionId: 'ios-life', role: 'ios_requester' }),
    { code: 'invalid_proof_scope' });
  assert.equal(await verifier.approveScope(binding), false);
  const authority = createAuthority({ store: h.store, policies: [], clock: () => h.clock.now });
  await assert.rejects(authority.approveDeviceQuestionScope({ ownerId: 'anon-life', workspaceId, role: 'ios_requester',
    requesterSessionId: 'ios-life', requesterId: device.requesterId, generation: 1, explicitRequest: true },
  { operation: 'question_scope_ready', workspaceId, scopeId: 'r', runId: 'r', scopeDigest: 'a'.repeat(64), deadlineMs: h.clock.now + 1,
    textInputSha256: 'a'.repeat(64), sourceVersions: [], policyIds: [] }, () => true));
  // Expired sessions free their slot under the per-account cap.
  await h.enrollDevice('anon-life', 'ios-life-2');
  await h.enrollDevice('anon-life', 'ios-life-3');
  await assert.rejects(h.enrollDevice('anon-life', 'ios-life-4'), { code: 'device_quota_exceeded' });
});

test('I-1 MEMOED_IOS_DEBUG_ALLOWED_UIDS limits debug enrollment to listed accounts; empty allows all', async () => {
  const h = await iosHarness({ allowedUids: ['demo-uid'] });
  await assert.rejects(h.enrollDevice('anon-other', 'ios-x'), { code: 'provisioning_denied', reason: 'owner_not_allowed' });
  assert.equal((await h.enrollDevice('demo-uid', 'ios-demo')).generation, 1);
  const env = (extra) => ({ MEMOED_AUTHORITY_HOST: '127.0.0.1', MEMOED_AUTHORITY_PORT: '2630',
    MEMOED_FIREBASE_PROJECT_ID: 'memoed-synthetic-test', GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
    MEMOED_APP_CHECK_APP_IDS: '1:111:android:def456,' + iosApp, MEMOED_POLICY_CATALOG_FILE: '/tmp/p.json',
    MEMOED_POLICY_CATALOG_SHA256: 'a'.repeat(64), MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=1:111:android:def456=' + 'ab'.repeat(32),
    MEMOED_SYNC_ORIGINALS_DIR: '/tmp/originals', MEMOED_IOS_APPS: iosApp, MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT: '1', ...extra });
  assert.deepEqual(readServeConfig(env({ MEMOED_IOS_DEBUG_ALLOWED_UIDS: 'uidA,uidB' })).ios.allowedUids, ['uidA', 'uidB']);
  assert.equal(Object.hasOwn(readServeConfig(env({ MEMOED_IOS_DEBUG_ALLOWED_UIDS: '' })).ios, 'allowedUids'), false);
  for (const bad of ['uid A', 'a,a', ',']) {
    assert.throws(() => readServeConfig(env({ MEMOED_IOS_DEBUG_ALLOWED_UIDS: bad })), { field: 'MEMOED_IOS_DEBUG_ALLOWED_UIDS' });
  }
  assert.throws(() => readServeConfig(env({ MEMOED_IOS_APPS: '', MEMOED_ALLOW_DEBUG_IOS_ENROLLMENT: '0',
    MEMOED_IOS_DEBUG_ALLOWED_UIDS: 'uidA' })), { field: 'MEMOED_IOS_DEBUG_ALLOWED_UIDS' });
});

test('I-1 / M-3 an operator revokes a session (freeing its slot) and resets an account quota', async () => {
  const h = await iosHarness();
  const first = await h.enrollDevice('anon-op', 'ios-a');
  await h.enrollDevice('anon-op', 'ios-b');
  await assert.rejects(h.enrollDevice('anon-op', 'ios-c'), { code: 'device_quota_exceeded' });
  assert.deepEqual(await revokeDeviceSession({ store: h.store, ownerId: 'anon-op', workspaceId, lane: 'ios', sessionId: 'ios-a' }),
    { lane: 'ios', sessionId: 'ios-a', revoked: true, alreadyRevoked: false });
  assert.equal(h.store.records.get(workspacePaths('anon-op', workspaceId)('iosDeviceSessions', 'ios-a')).revoked, true);
  const proofs = createPairProofStore({ store: h.store, clock: () => h.clock.now });
  await assert.rejects(proofs.challenge({ ownerId: 'anon-op', workspaceId, sessionId: 'ios-a', role: 'ios_requester' }),
    { code: 'invalid_proof_scope' });
  assert.ok(first.requesterId);
  await h.enrollDevice('anon-op', 'ios-c');
  assert.equal((await revokeDeviceSession({ store: h.store, ownerId: 'anon-op', workspaceId, lane: 'ios', sessionId: 'ios-a' }))
    .alreadyRevoked, true);
  await assert.rejects(revokeDeviceSession({ store: h.store, ownerId: 'anon-op', workspaceId, lane: 'ios', sessionId: 'missing' }),
    { code: 'session_not_found' });
  await assert.rejects(h.enrollDevice('anon-op', 'ios-d'), { code: 'device_quota_exceeded' });
  assert.deepEqual(await resetDeviceQuota({ store: h.store, ownerId: 'anon-op', lane: 'ios' }), { lane: 'ios', reset: true });
  await h.enrollDevice('anon-op', 'ios-d');
  assert.deepEqual(parseSessionArguments(['--owner', 'u', '--workspace', 'w', '--lane', 'web', '--session', 's']),
    { action: 'revoke', ownerId: 'u', workspaceId: 'w', lane: 'web', sessionId: 's' });
  assert.deepEqual(parseSessionArguments(['--owner', 'u', '--lane', 'ios', '--reset-quota']),
    { action: 'reset_quota', ownerId: 'u', lane: 'ios' });
  assert.throws(() => parseSessionArguments(['--owner', 'u', '--lane', 'mac', '--reset-quota']), { code: 'invalid_session_arguments' });
});

// ---------------------------------------------------------------- I-2 retention without TTL

// Every collection the server writes with deleteAfterMs, found in the source: each tx.set whose value names
// deleteAfterMs, with its path traced to a collection literal (directly, through a path variable, or a lane field).
function retentionWritesInSource() {
  const found = new Map();
  const lanes = Object.values(deviceQuestionLanes);
  const source = new URL('../src/', import.meta.url);
  for (const name of readdirSync(source).filter((file) => file.endsWith('.mjs'))) {
    const text = readFileSync(new URL(name, source), 'utf8');
    // Values spread into a write (const expiry = { ..., deleteAfterMs }) count as naming it.
    const spreads = [...text.matchAll(/const (\w+) = [^;]*deleteAfterMs/gu)].map((match) => '...' + match[1]);
    for (let at = text.indexOf('tx.set('); at >= 0; at = text.indexOf('tx.set(', at + 1)) {
      let depth = 0;
      let end = at + 6;
      for (; end < text.length; end++) {
        if (text[end] === '(') depth++;
        else if (text[end] === ')' && --depth === 0) break;
      }
      const call = text.slice(at + 7, end);
      if (!call.includes('deleteAfterMs') && !spreads.some((spread) => call.includes(spread))) continue;
      let first = call.slice(0, call.search(/,\s*[{.]/u)).trim();
      const variable = /^[A-Za-z]\w*$/u.exec(first);
      if (variable) {
        const definitions = [...text.slice(0, at).matchAll(new RegExp('\\b' + variable[0] + '\\s*=\\s*([^;\\n]+)', 'gu'))];
        first = definitions.at(-1)?.[1] ?? first;
      }
      // A path helper: use the expression its function returns.
      const helper = /^(\w+)\(/u.exec(first);
      if (helper && !['key', 'paths', 'makeKey', 'workspacePaths'].includes(helper[1])) {
        first = new RegExp('function ' + helper[1] + '\\([^)]*\\) \\{\\s*return ([^;]+);', 'u').exec(text)?.[1] ?? first;
      }
      const literal = /\(\s*'([A-Za-z]+)'/u.exec(first) ?? /^'([A-Za-z]+)\//u.exec(first);
      const laneField = /lane\.(sessions|grants|effects|evidence)/u.exec(first);
      // provisioning.mjs names its own enrollment lanes; elsewhere lane is a device question lane.
      const fileLanes = name === 'provisioning.mjs' ? [...enrollmentLanes.values()] : lanes;
      const names = literal ? [literal[1]] : laneField ? fileLanes.map((lane) => lane[laneField[1]]) : ['UNRESOLVED ' + name + ': ' + first];
      for (const collection of names) found.set(collection, name);
    }
  }
  return found;
}

test('I-2 every collection written with deleteAfterMs is swept, and the index file covers exactly the swept groups', () => {
  const written = retentionWritesInSource();
  for (const name of ['questionEvents', 'iosEnrollmentChallenges', 'iosEnrollmentEvidence', 'iosQuestionScopes', 'iosQuestionEffects',
    'iosQuestionEvidence', 'webEnrollmentNonces', 'webEnrollmentEvidence', 'webQuestionScopes', 'webQuestionEffects',
    'webQuestionEvidence', 'deviceNonces', 'iosDeviceSessions', 'deviceEnrollmentBudget']) {
    assert.ok(written.has(name), 'source scan finds ' + name);
  }
  const missing = [...written.keys()].filter((collection) => !retentionCollections.includes(collection));
  assert.deepEqual(missing, []);
  const indexes = JSON.parse(readFileSync(new URL('../firestore.indexes.json', import.meta.url), 'utf8'));
  assert.deepEqual(indexes.indexes, []);
  assert.deepEqual(indexes.fieldOverrides.map((entry) => entry.collectionGroup).sort(), [...retentionCollections].sort());
  for (const entry of indexes.fieldOverrides) {
    assert.equal(entry.fieldPath, 'deleteAfterMs');
    assert.ok(entry.indexes.some((index) => index.queryScope === 'COLLECTION_GROUP' && index.order === 'ASCENDING'));
    assert.equal(entry.ttl, undefined);
  }
  assert.equal(JSON.parse(readFileSync(new URL('../firebase.json', import.meta.url), 'utf8')).firestore.indexes, 'firestore.indexes.json');
});

test('I-2 the sweep keeps deleting in batches until a collection is clear or its cap is reached', async () => {
  const store = memoryStore();
  const paths = workspacePaths('owner-sweep', workspaceId);
  for (let index = 0; index < 250; index++) store.records.set(paths('deviceNonces', 'n' + index), { deleteAfterMs: 10 });
  for (let index = 0; index < 30; index++) store.records.set(paths('iosQuestionScopes', 'g' + index), { deleteAfterMs: 10 });
  store.records.set(paths('questionEvents', 'later'), { deleteAfterMs: 10_000 });
  assert.equal(await sweepRetention(store, () => 500), 280);
  assert.deepEqual([...store.records.keys()], [paths('questionEvents', 'later')]);
  for (let index = 0; index < 250; index++) store.records.set(paths('deviceNonces', 'm' + index), { deleteAfterMs: 10 });
  assert.equal(await sweepRetention(store, () => 500, { maxPerCollection: 120 }), 120);
  // A document that stays because its retention changed does not loop the sweep.
  const stubborn = { ...store, expiredRetention: async (collection) => collection === 'deviceNonces' ? [paths('deviceNonces', 'x')] : [],
    runTransaction: store.runTransaction };
  store.records.set(paths('deviceNonces', 'x'), { deleteAfterMs: 10_000 });
  assert.equal(await sweepRetention(stubborn, () => 500, { batchSize: 1 }), 0);
});

test('I-A a delete transaction failure in one collection does not starve the later collections', async () => {
  const store = memoryStore();
  const paths = workspacePaths('o', workspaceId);
  const first = retentionCollections[0];
  const last = retentionCollections.at(-1);
  store.records.set(paths(first, 'a'), { deleteAfterMs: 10 });
  store.records.set(paths(last, 'z'), { deleteAfterMs: 10 });
  const events = [];
  const failing = { ...store, expiredRetention: store.expiredRetention,
    runTransaction: async (body) => body({ get: async (path) => {
      if (path === paths(first, 'a')) throw Object.assign(new Error('aborted'), { code: 10 });
      return store.records.get(path);
    }, delete: (path) => store.records.delete(path) }) };
  assert.equal(await sweepRetention(failing, () => 500, { log: (event) => events.push(event) }), 1);
  assert.equal(store.records.has(paths(last, 'z')), false);
  assert.ok(store.records.has(paths(first, 'a')));
  assert.deepEqual(events.filter((event) => event.event === 'retention_sweep_failed'),
    [{ event: 'retention_sweep_failed', collection: first, phase: 'delete', error: '10' }]);
});

// ---------------------------------------------------------------- M-1 .. M-5

test('M-1 with the debug stage off, iOS enrollment challenges are refused at issue', async () => {
  const h = await iosHarness({ allowDebugEnrollment: false });
  await assert.rejects(h.enrollment.issueChallenge({ ownerId: 'anon' }, { operation: 'issue_ios_enrollment_challenge', workspaceId,
    sessionId: 's' }), { code: 'provisioning_denied', reason: 'debug_stage_disabled' });
});

test('M-2 a device lane cannot use a scope of another lane even under its own grant', async () => {
  const store = memoryStore();
  const policies = ['plan', 'explain'].map((task, index) => ({ id: 'ios-' + task, task, workflow: 'text_goal', attempts: 1,
    cloudAttempts: 1, countTokens: true, iosQuestion: true, digest: String(index + 1).repeat(64) }));
  const authority = createAuthority({ store, policies, clock: () => 1_000 });
  const actor = { ownerId: 'o', workspaceId, role: 'ios_requester', requesterSessionId: 's', requesterId: 'r', generation: 1,
    explicitRequest: true };
  const paths = workspacePaths('o', workspaceId);
  store.records.set(paths('iosDeviceSessions', 's'), { requesterId: 'r', generation: 1, revoked: false });
  await planOnlyRun({ authority, actor, workspaceId, runId: 'run-m2', now: () => 1_000, policies, sources: [] });
  const scopePath = paths('scopes', 'run-m2');
  const snapshot = { operation: 'snapshot', workspaceId, scopeId: 'run-m2', runId: 'run-m2' };
  assert.equal((await authority.execute(actor, snapshot)).cloudAi, true);
  store.records.set(scopePath, { ...store.records.get(scopePath), deviceLane: 'web' });
  await assert.rejects(authority.execute(actor, snapshot), { code: 'authority_denied' });
  const { deviceLane: _lane, ...androidShaped } = store.records.get(scopePath);
  store.records.set(scopePath, androidShaped);
  await assert.rejects(authority.execute(actor, snapshot), { code: 'authority_denied' });
});

test('M-4 the iOS and web registration routes are rate limited per owner and keep the App Check binding', async () => {
  const store = memoryStore();
  const limiter = createRateLimiter({ max: 2, windowMs: 60_000, dailyMax: 100, clock: () => 1_000 });
  const appChecks = [];
  const { routes } = deviceLaneRoutes({ clock: () => 1_000, limited: (execute) => limitOwnerRoute(limiter, execute),
    ports: { store, verifyDeviceAppCheck: async (role, token, binding) => appChecks.push([role, token, binding.firebaseAppId]) > 0
      && token === 'ok' },
    ios: { appIds: [iosApp], allowDebugEnrollment: true }, web: { appIds: ['1:111:web:abc'], origins: ['https://a.example'] } });
  for (const operation of ['register_ios_device', 'register_web_device']) {
    const route = routes.get(operation);
    assert.equal(route.ownerOnly, true);
    const command = { operation, selection: { firebaseAppId: operation.includes('ios') ? iosApp : '1:111:web:abc' } };
    await assert.rejects(route.execute({ ownerId: operation }, command, { appCheckToken: 'bad' }), { code: 'provisioning_denied' });
    await assert.rejects(route.execute({ ownerId: operation }, command, { appCheckToken: 'ok' }), { code: 'provisioning_denied' });
    await assert.rejects(route.execute({ ownerId: operation }, command, { appCheckToken: 'ok' }), { code: 'rate_limited' });
  }
  assert.deepEqual(appChecks.map(([role, token]) => [role, token]), [['ios_requester', 'bad'], ['ios_requester', 'ok'],
    ['web_requester', 'bad'], ['web_requester', 'ok']]);
});

test('M-5 refusal events dropped by the per-account or server-wide limit are counted in the log', async () => {
  const store = memoryStore();
  const logs = [];
  let now = 1_000;
  const limiter = createRateLimiter({ max: 1, windowMs: 60_000, dailyMax: 100, clock: () => now });
  const globalLimiter = createRateLimiter({ max: 2, windowMs: 60_000, dailyMax: 100, clock: () => now });
  const events = createQuestionEventLog({ store, clock: () => now, limiter, globalLimiter, log: (entry) => logs.push(entry) });
  const record = (ownerId) => events.record({ ownerId, workspaceId, runId: 'run-12345678', kind: 'deny' });
  assert.equal(await record('a'), true);
  assert.equal(await record('a'), false); // account limit
  assert.equal(await record('b'), true);
  assert.equal(await record('c'), false); // server-wide limit
  assert.equal(await record('d'), false);
  assert.deepEqual(logs.map(({ event, limit, dropped }) => [event, limit, dropped]),
    [['question_event_dropped', 'account', 1], ['question_event_dropped', 'all', 1]]);
  now += 61_000;
  assert.equal(await record('e'), true);
  assert.equal(await record('e'), false);
  assert.deepEqual(logs.at(-1).dropped, 1);
  assert.ok(logs.every((entry) => !JSON.stringify(entry).includes('"a"') && typeof entry.at === 'string'));
});

// ---------------------------------------------------------------- nginx default server

test('the nginx vhost installs last and a check refuses it as the default server of a shared address', () => {
  const conf = readFileSync(new URL('../../deploy/server/nginx/api.memoed.app.conf', import.meta.url), 'utf8');
  assert.doesNotMatch(conf, /^\s*listen[^\n#]*default_server/mu);
  assert.match(conf, /sites-enabled\/zz-api\.memoed\.app\.conf/u);
  assert.match(conf, /check-default-server\.sh/u);
  const readme = readFileSync(new URL('../../deploy/server/README.md', import.meta.url), 'utf8');
  assert.doesNotMatch(readme, /sites-enabled\/api\.memoed\.app\.conf/u);
  assert.match(readme, /sites-enabled\/zz-api\.memoed\.app\.conf/u);
  assert.match(readme, /check-default-server\.sh/u);
  assert.match(readme, /Spark에서는 스윕이 필수/u);
  const script = fileURLToPath(new URL('../../deploy/server/nginx/check-default-server.sh', import.meta.url));
  const ours = ['# configuration file /etc/nginx/sites-enabled/NAME:', 'server {', '    listen 80;', '    server_name api.memoed.app;',
    '    return 301 https://$host$request_uri;', '}', 'server {', '    listen 443 ssl http2;', '    listen [::]:443 ssl http2;',
    '    server_name api.memoed.app;', '    location / { return 404; }', '}'];
  const other = (extra = '') => ['# configuration file /etc/nginx/sites-enabled/other:', 'server {', '    listen 443 ssl' + extra + '; # x',
    '    server_name other.example.com;', '    location / { root /srv; }', '}'];
  const check = (lines) => spawnSync('sh', [script], { input: lines.join('\n') + '\n', encoding: 'utf8' });
  const first = check([...ours.map((line) => line.replace('NAME', 'api.memoed.app.conf')), ...other()]);
  assert.equal(first.status, 1, first.stdout);
  assert.match(first.stdout, /\*:443 default: api\.memoed\.app .*takes other sites/u);
  const last = check([...other(), ...ours.map((line) => line.replace('NAME', 'zz-api.memoed.app.conf'))]);
  assert.equal(last.status, 0, last.stdout);
  assert.match(last.stdout, /\*:443 default: other\.example\.com/u);
  // An explicit default_server elsewhere keeps it even when this vhost is read first.
  assert.equal(check([...ours.map((line) => line.replace('NAME', 'api.memoed.app.conf')), ...other(' default_server')]).status, 0);
  // Alone on an address it is the default of nothing shared.
  assert.equal(check(ours.map((line) => line.replace('NAME', 'zz-api.memoed.app.conf'))).status, 0);
  // 0.0.0.0:443 is the same address as 443; [::]:443 is checked on its own.
  const wildcard = check([...ours.map((line) => line.replace('NAME', 'api.memoed.app.conf')),
    ...other().map((line) => line.replace('listen 443 ssl', 'listen 0.0.0.0:443 ssl'))]);
  assert.equal(wildcard.status, 1, wildcard.stdout);
  const v6 = check([...ours.map((line) => line.replace('NAME', 'api.memoed.app.conf')),
    ...other().map((line) => line.replace('listen 443 ssl', 'listen [::]:443 ssl'))]);
  assert.equal(v6.status, 1, v6.stdout);
  assert.match(v6.stdout, /\[::\]:443 default: api\.memoed\.app/u);
  // Fail closed: an empty dump, or one without this vhost, is not a pass.
  assert.equal(check([]).status, 2);
  assert.equal(check(other()).status, 2);
});
