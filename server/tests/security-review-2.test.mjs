// Regression tests for the 2026-11-25 server security re-review (I-A1..I-A5, M-1, M-3, M-4).
// Synthetic data only; no Google endpoint is called.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';

import { createAndroidQuestionVerifier } from '../src/android-receipt.mjs';
import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';
import { createProductionMaintenance } from '../src/maintenance.mjs';
import { createOriginalStore } from '../src/original-store.mjs';
import { readServeConfig } from '../src/serve.mjs';
import { createSyncRoutes, syncWorkspaceId } from '../src/sync-routes.mjs';
import { createSelectedSync } from '../src/sync.mjs';
import { memoryStore } from './memory-store.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const ownerId = 'owner-synthetic';
const workspaceId = 'workspace';
const ns = syncWorkspaceId(workspaceId);
const releaseApp = '1:111:android:abc123';
const apps = [{ packageName: 'co.twoweeks.memoedagent', firebaseAppId: releaseApp, signingCertSha256: 'ab'.repeat(32) }];
const bytes = Buffer.from('synthetic original bytes', 'utf8');
const source = (sourceId = 's') => ({ sourceId, version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 } });
const registered = (sourceId = 's') => ({ sourceId, rowRevision: 1, contentRevision: 1, accessEpoch: 1, tombstoneGeneration: 1,
  contentDigest: sha(bytes) });
const payload = (sourceId = 's') => JSON.stringify({ schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId, purpose: 'sync',
  sources: [source(sourceId)], collections: [], excerpts: [], originals: [{ source: source(sourceId), originalSha256: sha(bytes),
    bytes: bytes.length, prepared: { sha256: sha(bytes), bytes: bytes.length, mime: 'text/plain', metadataPolicy: 'memoed-export@1' } }] });

const directory = mkdtempSync(join(tmpdir(), 'memoed-review2-'));
test.after(() => {
  for (const dir of readdirSync(directory)) {
    try { chmodSync(join(directory, dir, 'lost+found'), 0o700); } catch { /* absent */ }
  }
  rmSync(directory, { recursive: true, force: true });
});
let roots = 0;
function freshRoot() {
  const root = join(directory, 'root-' + ++roots);
  mkdirSync(root, { mode: 0o700 });
  return root;
}
function files(root) {
  const found = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) {
    if (name === 'lost+found') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path); else found.push(path);
  } };
  walk(root);
  return found;
}

async function syncService({ limits = {}, root = freshRoot(), originalsOverride, authTimeSec = 0, now = () => 1_000_000 } = {}) {
  const store = memoryStore();
  const authority = createAuthority({ store, policies: [], clock: () => 25 });
  const baseOriginals = await createOriginalStore({ root });
  const originals = originalsOverride ? originalsOverride(baseOriginals) : baseOriginals;
  const sync = createSelectedSync({ store, clock: () => 25 });
  const routes = createSyncRoutes({ store, authority, sync, originals, limits: { markGraceMs: 0, ...limits }, clock: now });
  const server = createAuthorityHttpServer({ authority: { execute() { throw new Error('unexpected'); } },
    authenticate() { throw new Error('unexpected'); },
    sync: { routes, async authenticateAccount({ authorization, appCheckToken }) {
      if (appCheckToken !== 'app-check' || authorization !== 'Bearer google') {
        throw Object.assign(new Error('authentication_required'), { code: 'authentication_required' });
      }
      return { ownerId, authTimeSec: typeof authTimeSec === 'function' ? authTimeSec() : authTimeSec };
    } } });
  const origin = await server.listen();
  const secrets = new Map();
  const auth = { authorization: 'Bearer google', 'x-firebase-appcheck': 'app-check' };
  const secretHeader = (deviceId) => secrets.has(deviceId) ? { 'x-memoed-device-secret': secrets.get(deviceId) } : {};
  async function call(operation, deviceId, fields = {}, headers = {}) {
    const response = await fetch(origin + '/v0/sync', { method: 'POST', headers: { ...auth, ...secretHeader(deviceId),
      'content-type': 'application/json', ...headers }, body: JSON.stringify({ operation, workspaceId, deviceId, ...fields }) });
    const body = await response.json();
    if (body.result?.deviceSecret) secrets.set(deviceId, body.result.deviceSecret);
    return { status: response.status, body };
  }
  const originalHeaders = (deviceId, scopeId, sourceId = 's') => ({ ...auth, ...secretHeader(deviceId), 'x-memoed-workspace': workspaceId,
    'x-memoed-device': deviceId, 'x-memoed-scope': scopeId, 'x-memoed-source': sourceId, 'x-memoed-sha256': sha(bytes),
    'content-type': 'application/octet-stream', 'content-length': String(bytes.length) });
  async function upload(deviceId, scopeId, body = bytes, sourceId = 's') {
    const response = await fetch(origin + '/v0/sync-original', { method: 'POST', body, duplex: 'half',
      headers: originalHeaders(deviceId, scopeId, sourceId) });
    return { status: response.status, body: await response.json() };
  }
  async function scope(scopeId, sourceId = 's') {
    for (const device of ['sender', 'recipient']) if (!secrets.has(device)) assert.equal((await call('sync_register_device', device)).status, 200);
    if (!store.records.has(workspacePaths(ownerId, ns)('sources', sourceId))) {
      const recorded = await call('sync_record_source', 'sender', { source: registered(sourceId), expectedRowRevision: 0, deleted: false });
      if (recorded.status !== 200) return recorded;
    }
    const approved = await call('sync_approve', 'sender', { scopeId, recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: scopeId + ':dispatch', payloadJson: payload(sourceId), explicitRequest: true });
    if (approved.status !== 200) return approved;
    assert.equal((await call('sync_publish', 'sender', { scopeId, effectId: scopeId + ':dispatch', payloadJson: payload(sourceId) })).status, 200);
    return approved;
  }
  return { store, root, origin, routes, sync, authority, call, upload, scope, secrets, originalHeaders, close: () => server.close() };
}

// ---------------------------------------------------------------- I-A1

test('I-A1 a root-owned lost+found does not stop clean-up, usage or reconcile', async () => {
  const root = freshRoot();
  mkdirSync(join(root, 'lost+found'));
  writeFileSync(join(root, 'lost+found', 'orphan'), 'x');
  chmodSync(join(root, 'lost+found'), 0o000);
  const s = await syncService({ root });
  try {
    await s.scope('one');
    assert.equal((await s.upload('sender', 'one')).status, 200);
    const owner = readdirSync(root).find((name) => /^[0-9a-f]{64}$/u.test(name));
    const stale = join(root, owner, '.upload-stale');
    writeFileSync(stale, 'x');
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(stale, old, old);
    const originals = await createOriginalStore({ root });
    assert.equal(await originals.cleanTemporary(60 * 60_000), 1);
    assert.equal(await originals.usage(ownerId), bytes.length);
    await s.call('sync_revoke', 'sender', { scopeId: 'one' });
    const result = await s.routes.reconcile({ full: true });
    assert.equal(typeof result.scanned, 'number');
  } finally { await s.close(); }
});

test('I-A1 start-up clean-up failure is logged and each maintenance stage runs independently', async () => {
  const events = [];
  let reconciled = 0;
  const maintenance = createProductionMaintenance({ clock: () => 0, log: (event) => events.push(event),
    originals: { cleanTemporary: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } } });
  await maintenance.startup();
  assert.equal(events.at(-1).event, 'startup_cleanup_failed');
  await maintenance.run({
    store: { expiredRetention: async () => { throw Object.assign(new Error('x'), { code: 'FAILED_PRECONDITION' }); } },
    sync: { routes: { reconcile: async () => { reconciled++; return { scanned: 0, purged: 0 }; } } },
  });
  assert.equal(reconciled, 1);
  assert.ok(events.some((event) => event.event === 'maintenance_stage_failed' && event.stage === 'temporaries'));
});

// ---------------------------------------------------------------- I-A2

test('I-A2 periodic reconcile reads only dirty scopes; a full pass runs once a day and caches source versions', async () => {
  let failRemove = false;
  const s = await syncService({ limits: { accountMaxScopes: 20 }, originalsOverride: (base) => ({ ...base,
    removeScope: async (target) => { if (failRemove) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return base.removeScope(target); } }) });
  try {
    for (let index = 0; index < 8; index++) await s.scope('scope-' + index);
    assert.equal((await s.upload('sender', 'scope-0')).status, 200);
    // Clean state: a periodic pass reads nothing per scope.
    s.store.resetCounts();
    await s.routes.reconcile({ full: false });
    assert.equal(s.store.counts.gets, 0);
    // A revoke that committed but failed to delete its file leaves a dirty mark.
    failRemove = true;
    assert.notEqual((await s.call('sync_revoke', 'sender', { scopeId: 'scope-0' })).status, 200);
    failRemove = false;
    assert.equal(files(s.root).length, 1);
    s.store.resetCounts();
    const periodic = await s.routes.reconcile({ full: false });
    assert.equal(files(s.root).length, 0);
    assert.equal(periodic.scanned, 1);
    assert.ok(s.store.counts.gets <= 12, 'periodic reads: ' + s.store.counts.gets);
    // The finished scope keeps only a minimal sync:false record (fourth review, I-A).
    const record = s.store.records.get(workspacePaths(ownerId, ns)('selectedSync', 'scope-0'));
    assert.deepEqual([record.sync, record.sources, record.payloadJson], [false, [], null]);
    s.store.resetCounts();
    await s.routes.reconcile({ full: false });
    assert.equal(s.store.counts.gets, 0, 'the dirty mark was cleared');
    // Full pass: every scope, but the shared source version is read once.
    s.store.resetCounts();
    const full = await s.routes.reconcile({ full: true });
    assert.equal(full.scanned, 8);
    assert.equal(s.store.counts.getPaths.filter((path) => path === workspacePaths(ownerId, ns)('sources', 's')).length, 1);
  } finally { await s.close(); }
});

test('I-A2 a correction that crashed before deleting files is finished by the next periodic pass', async () => {
  let failRetain = true;
  const s = await syncService({ originalsOverride: (base) => ({ ...base,
    retainSource: async (...args) => { if (failRetain) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return base.retainSource(...args); } }) });
  try {
    failRetain = false;
    await s.scope('one');
    assert.equal((await s.upload('sender', 'one')).status, 200);
    failRetain = true;
    assert.notEqual((await s.call('sync_record_source', 'sender', { source: { ...registered(), rowRevision: 2, contentRevision: 2,
      contentDigest: sha('corrected') }, expectedRowRevision: 1, deleted: false })).status, 200);
    failRetain = false;
    assert.equal(files(s.root).length, 1);
    await s.routes.reconcile({ full: false });
    assert.equal(files(s.root).length, 0);
  } finally { await s.close(); }
});

test('I-A2 accounts are capped in sources and the maintenance runs a full reconcile once a day', async () => {
  const s = await syncService({ limits: { accountMaxSources: 1 } });
  try {
    await s.scope('one', 's');
    assert.deepEqual((await s.call('sync_record_source', 'sender', { source: registered('t'), expectedRowRevision: 0, deleted: false })).body,
      { error: 'sync_quota_exceeded' });
    // Correcting an existing source is not a new source.
    assert.equal((await s.call('sync_record_source', 'sender', { source: { ...registered(), rowRevision: 2, contentRevision: 2,
      contentDigest: sha('c') }, expectedRowRevision: 1, deleted: false })).status, 200);
  } finally { await s.close(); }
  let now = 0;
  const modes = [];
  const maintenance = createProductionMaintenance({ clock: () => now, log: () => {}, originals: { cleanTemporary: async () => 0 } });
  const context = { store: { expiredRetention: async () => [] }, sync: { routes: { reconcile: async ({ full }) => { modes.push(full); return {}; } } } };
  await maintenance.run(context);
  now = 600_000;
  await maintenance.run(context);
  now = 86_400_000 + 1;
  await maintenance.run(context);
  assert.deepEqual(modes, [true, false, true]);
});

// ---------------------------------------------------------------- I-A3

test('I-A3 an account can revoke a device without its secret, freeing the slot and its scopes', async () => {
  const s = await syncService({ limits: { accountMaxDevices: 2, accountMaxScopes: 1 } });
  try {
    await s.scope('one');
    assert.equal((await s.upload('sender', 'one')).status, 200);
    const oldSecret = s.secrets.get('sender');
    s.secrets.delete('sender'); // the secret is lost
    const revoked = await s.call('sync_revoke_device', 'sender');
    assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
    assert.equal(files(s.root).length, 0);
    assert.deepEqual((await s.call('sync_receive', 'sender', { scopeId: 'one' }, { 'x-memoed-device-secret': oldSecret })).body,
      { error: 'authority_denied' });
    assert.equal((await s.call('sync_register_device', 'third')).status, 200, 'the device slot was returned');
    assert.equal((await s.call('sync_register_device', 'sender')).status, 409, 'the slot cap still holds');
    assert.equal((await s.call('sync_revoke_device', 'third')).status, 200);
    assert.equal((await s.call('sync_register_device', 'sender')).status, 200, 'a revoked deviceId can register again');
    // The revoked scope no longer counts toward accountMaxScopes.
    const again = await s.call('sync_approve', 'sender', { scopeId: 'two', recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: 'two:dispatch', payloadJson: payload(), explicitRequest: true });
    assert.equal(again.status, 200, JSON.stringify(again.body));
  } finally { await s.close(); }
});

test('I-A3 a revoked scope frees its slot, and a device secret rotates with the old secret or a recent sign-in', async () => {
  let authTime = 0;
  const s = await syncService({ limits: { accountMaxScopes: 1 }, authTimeSec: () => authTime, now: () => 1_000_000 });
  try {
    await s.scope('one');
    assert.deepEqual((await s.scope('two')).body, { error: 'sync_quota_exceeded' });
    await s.call('sync_revoke', 'sender', { scopeId: 'one' });
    assert.equal((await s.scope('two')).status, 200);

    const before = s.secrets.get('sender');
    const rotated = await s.call('sync_rotate_device_secret', 'sender');
    assert.equal(rotated.status, 200);
    assert.notEqual(s.secrets.get('sender'), before);
    assert.deepEqual((await s.call('sync_receive', 'sender', { scopeId: 'two' }, { 'x-memoed-device-secret': before })).body,
      { error: 'authority_denied' });
    s.secrets.delete('sender');
    assert.deepEqual((await s.call('sync_rotate_device_secret', 'sender')).body, { error: 'recent_login_required' });
    authTime = 1_000 - 60; // signed in a minute ago (clock is 1,000,000 ms)
    assert.equal((await s.call('sync_rotate_device_secret', 'sender')).status, 200);
    assert.equal(typeof s.secrets.get('sender'), 'string');
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- I-A4

test('I-A4 turning the boot relaxation off stops sessions enrolled with an unlocked or unverified boot', async () => {
  const store = memoryStore();
  const paths = workspacePaths(ownerId, 'android-workspace');
  const session = { requesterId: 'device', generation: 1, revoked: false, firebaseAppId: releaseApp, publicKey: 'x',
    attestation: { securityLevel: 'trusted_environment', packageName: 'co.twoweeks.memoedagent', deviceLocked: false, verifiedBootState: 'unverified' } };
  store.records.set(paths('androidDeviceSessions', 'session'), session);
  const binding = { ownerId, workspaceId: 'android-workspace', requesterId: 'device', requesterSessionId: 'session', generation: 1,
    runId: 'run', textInputSha256: 'a'.repeat(64), policyIds: ['p'], policyDigests: ['d'.repeat(64)], deadlineMs: 10_000 };
  const strict = createAndroidQuestionVerifier({ store, apps, clock: () => 0 });
  assert.equal(await strict.approveScope(binding), false);
  const relaxed = createAndroidQuestionVerifier({ store, apps, clock: () => 0, allowUnverifiedBoot: true });
  assert.equal(await relaxed.approveScope(binding), true);
  store.records.set(paths('androidDeviceSessions', 'session'), { ...session,
    attestation: { ...session.attestation, deviceLocked: true, verifiedBootState: 'verified' } });
  assert.equal(await strict.approveScope(binding), true);
  // A session recorded before boot state was stored is treated as unverified.
  store.records.set(paths('androidDeviceSessions', 'session'), { ...session,
    attestation: { securityLevel: 'trusted_environment', packageName: 'co.twoweeks.memoedagent' } });
  assert.equal(await strict.approveScope(binding), false);
});

// ---------------------------------------------------------------- I-A5

test('I-A5 accounts are rate limited (writes lower than reads), hold one upload slot and must keep a minimum upload rate', async () => {
  const s = await syncService({ limits: { writeRate: { max: 4, windowMs: 60_000, dailyMax: 100 }, readRate: { max: 50, windowMs: 60_000, dailyMax: 1000 } } });
  try {
    for (const device of ['sender', 'recipient']) await s.call('sync_register_device', device); // 2 writes
    await s.call('sync_record_source', 'sender', { source: registered(), expectedRowRevision: 0, deleted: false }); // 3
    await s.call('sync_approve', 'sender', { scopeId: 'one', recipientDeviceId: 'recipient', consentEpoch: 1, effectId: 'one:dispatch',
      payloadJson: payload(), explicitRequest: true }); // 4
    assert.deepEqual((await s.call('sync_publish', 'sender', { scopeId: 'one', effectId: 'one:dispatch', payloadJson: payload() })).body,
      { error: 'rate_limited' });
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'one' })).status, 200, 'reads have their own budget');
  } finally { await s.close(); }

  const slots = await syncService({ limits: { maxConcurrentUploads: 5, uploadIdleMs: 300 } });
  try {
    await slots.scope('one');
    await slots.scope('two');
    let release;
    const slow = new ReadableStream({ start(controller) { controller.enqueue(bytes.subarray(0, 4)); release = () => {
      controller.enqueue(bytes.subarray(4)); controller.close(); }; } });
    const first = fetch(slots.origin + '/v0/sync-original', { method: 'POST', body: slow, duplex: 'half',
      headers: slots.originalHeaders('sender', 'one') });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual((await slots.upload('sender', 'two')).body, { error: 'rate_limited' }, 'one upload slot per account');
    release();
    assert.equal((await first).status, 200);

    // A raw client that sends four body bytes and then stalls.
    const response = await new Promise((resolve, reject) => {
      const request = httpRequest(slots.origin + '/v0/sync-original', { method: 'POST', headers: slots.originalHeaders('sender', 'two') },
        (reply) => {
          let text = '';
          reply.on('data', (chunk) => { text += chunk; });
          reply.on('end', () => resolve({ status: reply.statusCode, body: JSON.parse(text) }));
        });
      request.on('error', reject);
      request.write(bytes.subarray(0, 4));
    });
    assert.equal(response.status, 408);
    assert.deepEqual(response.body, { error: 'upload_too_slow' });
    assert.equal(files(slots.root).filter((path) => path.includes('.upload-')).length, 0);
  } finally { await slots.close(); }
});

// ---------------------------------------------------------------- M-1, M-3, M-4

test('M-1 authority routes refuse the Sync workspace prefix before authentication', async () => {
  let authenticated = 0;
  const server = createAuthorityHttpServer({ authority: { execute() { return {}; } },
    authenticate() { authenticated++; return { ownerId, requesterId: 'device' }; } });
  const origin = await server.listen();
  try {
    for (const path of ['/v0/authority', '/v0/android-question-verification']) {
      const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: path === '/v0/authority' ? 'snapshot' : 'question_scope_ready', workspaceId: 'sync:workspace' }) });
      assert.equal(response.status, 400, path);
      await response.json();
    }
    assert.equal(authenticated, 0);
  } finally { await server.close(); }
});

test('M-3 a device and its secret are created in one transaction', async () => {
  const s = await syncService();
  try {
    s.store.resetCounts();
    assert.equal((await s.call('sync_register_device', 'phone')).status, 200);
    assert.equal(s.store.counts.transactions, 1);
    const paths = workspacePaths(ownerId, ns);
    assert.ok(s.store.records.get(paths('syncDevices', 'phone')));
    assert.ok(s.store.records.get(paths('syncDeviceSecrets', 'phone')));
  } finally { await s.close(); }
});

test('M-4 device challenge limits default to about 100 questions a day and are configurable', () => {
  const base = { MEMOED_AUTHORITY_HOST: '127.0.0.1', MEMOED_AUTHORITY_PORT: '2630', MEMOED_FIREBASE_PROJECT_ID: 'memoed-synthetic-test',
    GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/x', MEMOED_APP_CHECK_APP_IDS: releaseApp,
    MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=' + releaseApp + '=' + 'ab'.repeat(32), MEMOED_SYNC_ORIGINALS_DIR: '/data',
    MEMOED_POLICY_CATALOG_FILE: '/p.json', MEMOED_POLICY_CATALOG_SHA256: 'a'.repeat(64) };
  assert.deepEqual(readServeConfig(base).deviceChallengeRate, { max: 60, windowMs: 60_000, dailyMax: 3_000 });
  assert.deepEqual(readServeConfig({ ...base, MEMOED_DEVICE_CHALLENGE_PER_MINUTE: '30', MEMOED_DEVICE_CHALLENGE_PER_DAY: '500' })
    .deviceChallengeRate, { max: 30, windowMs: 60_000, dailyMax: 500 });
  assert.throws(() => readServeConfig({ ...base, MEMOED_DEVICE_CHALLENGE_PER_DAY: '0' }), { field: 'MEMOED_DEVICE_CHALLENGE_PER_DAY' });
});
