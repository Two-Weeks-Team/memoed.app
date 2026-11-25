// Regression tests for the third server security review (I-1, I-2, M-3..M-5, auth_time).
// Synthetic data only; no Google endpoint is called.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';

import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';
import { createOriginalStore } from '../src/original-store.mjs';
import { readServeConfig } from '../src/serve.mjs';
import { createSyncRoutes, syncWorkspaceId } from '../src/sync-routes.mjs';
import { createSelectedSync } from '../src/sync.mjs';
import { memoryStore } from './memory-store.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const workspaceId = 'workspace';
const ns = syncWorkspaceId(workspaceId);
const bytes = Buffer.from('synthetic original bytes', 'utf8');
const source = (sourceId = 's') => ({ sourceId, version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 } });
const registered = (sourceId = 's') => ({ sourceId, rowRevision: 1, contentRevision: 1, accessEpoch: 1, tombstoneGeneration: 1,
  contentDigest: sha(bytes) });
const payload = (ownerId, sourceId = 's') => JSON.stringify({ schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId,
  purpose: 'sync', sources: [source(sourceId)], collections: [], excerpts: [], originals: [{ source: source(sourceId),
    originalSha256: sha(bytes), bytes: bytes.length, prepared: { sha256: sha(bytes), bytes: bytes.length, mime: 'text/plain',
      metadataPolicy: 'memoed-export@1' } }] });

const directory = mkdtempSync(join(tmpdir(), 'memoed-review3-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));
let roots = 0;
function freshRoot() {
  const root = join(directory, 'root-' + ++roots);
  mkdirSync(root, { mode: 0o700 });
  return root;
}
function files(root, filter = () => true) {
  const found = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path); else if (filter(name)) found.push(path);
  } };
  walk(root);
  return found;
}

// Tokens "google-<owner>" authenticate as <owner>.
async function syncService({ limits = {}, root = freshRoot(), originalsOverride, now = () => 1_000_000, authTimeSec, log } = {}) {
  const store = memoryStore();
  const authority = createAuthority({ store, policies: [], clock: () => 25 });
  const base = await createOriginalStore({ root });
  const originals = originalsOverride ? originalsOverride(base) : base;
  const sync = createSelectedSync({ store, clock: () => 25 });
  const routes = createSyncRoutes({ store, authority, sync, originals, limits: { markGraceMs: 0, ...limits }, clock: now, log });
  const server = createAuthorityHttpServer({ authority: { execute() { throw new Error('unexpected'); } },
    authenticate() { throw new Error('unexpected'); },
    sync: { routes, async authenticateAccount({ authorization, appCheckToken }) {
      const match = /^Bearer google-([a-z0-9-]+)$/u.exec(authorization ?? '');
      if (appCheckToken !== 'app-check' || !match) throw Object.assign(new Error('authentication_required'), { code: 'authentication_required' });
      return { ownerId: match[1], ...(authTimeSec === undefined ? {} : { authTimeSec: authTimeSec() }) };
    } } });
  const origin = await server.listen();
  const secrets = new Map();
  const auth = (owner) => ({ authorization: 'Bearer google-' + owner, 'x-firebase-appcheck': 'app-check' });
  const key = (owner, deviceId) => owner + '/' + deviceId;
  const secretHeader = (owner, deviceId) => secrets.has(key(owner, deviceId)) ? { 'x-memoed-device-secret': secrets.get(key(owner, deviceId)) } : {};
  async function call(owner, operation, deviceId, fields = {}) {
    const response = await fetch(origin + '/v0/sync', { method: 'POST', headers: { ...auth(owner), ...secretHeader(owner, deviceId),
      'content-type': 'application/json' }, body: JSON.stringify({ operation, workspaceId, deviceId, ...fields }) });
    const body = await response.json();
    if (body.result?.deviceSecret) secrets.set(key(owner, deviceId), body.result.deviceSecret);
    return { status: response.status, body };
  }
  const originalHeaders = (owner, scopeId) => ({ ...auth(owner), ...secretHeader(owner, 'sender'), 'x-memoed-workspace': workspaceId,
    'x-memoed-device': 'sender', 'x-memoed-scope': scopeId, 'x-memoed-source': 's', 'x-memoed-sha256': sha(bytes),
    'content-type': 'application/octet-stream', 'content-length': String(bytes.length) });
  async function upload(owner, scopeId, body = bytes) {
    const response = await fetch(origin + '/v0/sync-original', { method: 'POST', body, duplex: 'half', headers: originalHeaders(owner, scopeId) });
    return { status: response.status, body: await response.json() };
  }
  async function scope(owner, scopeId) {
    for (const device of ['sender', 'recipient']) {
      if (!secrets.has(key(owner, device))) assert.equal((await call(owner, 'sync_register_device', device)).status, 200);
    }
    if (!store.records.has(workspacePaths(owner, ns)('sources', 's'))) {
      assert.equal((await call(owner, 'sync_record_source', 'sender', { source: registered(), expectedRowRevision: 0, deleted: false })).status, 200);
    }
    const approved = await call(owner, 'sync_approve', 'sender', { scopeId, recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: scopeId + ':dispatch', payloadJson: payload(owner), explicitRequest: true });
    if (approved.status !== 200) return approved;
    assert.equal((await call(owner, 'sync_publish', 'sender', { scopeId, effectId: scopeId + ':dispatch', payloadJson: payload(owner) })).status, 200);
    return approved;
  }
  return { store, root, origin, routes, call, upload, scope, secrets, originalHeaders, close: () => server.close() };
}

// ---------------------------------------------------------------- I-1

test('I-1 approve/revoke cycles leave no scope or effect documents and keep reads constant', async () => {
  const s = await syncService({ limits: { accountMaxScopes: 1 } });
  try {
    const perCycle = [];
    for (let cycle = 0; cycle < 12; cycle++) {
      s.store.resetCounts();
      const scopeId = 'cycle-' + cycle;
      assert.equal((await s.scope('alice', scopeId)).status, 200, 'cycle ' + cycle);
      assert.equal((await s.call('alice', 'sync_revoke', 'sender', { scopeId })).status, 200);
      perCycle.push(s.store.counts.gets);
    }
    const paths = [...s.store.records.keys()];
    // Only minimal sync:false revocation records remain (fourth review, I-A), and they expire.
    const scopes = paths.filter((path) => path.split('/').at(-2) === 'selectedSync').map((path) => s.store.records.get(path));
    assert.ok(scopes.every((record) => record.sync === false && record.sources.length === 0 && record.payloadJson === null
      && Number.isSafeInteger(record.deleteAfterMs)));
    assert.equal(paths.filter((path) => path.split('/').at(-2) === 'selectedSyncEffects').length, 0);
    assert.equal(paths.filter((path) => path.startsWith('syncDirty/')).length, 0);
    assert.equal(Math.max(...perCycle.slice(2)), Math.min(...perCycle.slice(2)), 'reads per cycle: ' + perCycle.join(','));
  } finally { await s.close(); }
});

test('I-1 revoking a device queries its scopes by sender and recipient instead of walking the workspace', async () => {
  const s = await syncService({ limits: { accountMaxScopes: 40 } });
  try {
    for (let index = 0; index < 10; index++) await s.scope('alice', 'scope-' + index);
    await s.call('alice', 'sync_register_device', 'tablet');
    s.store.resetCounts();
    assert.equal((await s.call('alice', 'sync_revoke_device', 'tablet')).status, 200);
    assert.deepEqual(s.store.counts.queries.sort(), ['recipientDeviceId', 'senderDeviceId']);
    assert.equal(s.store.counts.getPaths.filter((path) => path.split('/').at(-2) === 'selectedSync').length, 0);
  } finally { await s.close(); }
});

test('I-1 a tombstone for an unknown source creates nothing, and tombstoned sources keep their quota slot', async () => {
  const s = await syncService({ limits: { accountMaxSources: 1 } });
  try {
    await s.call('alice', 'sync_register_device', 'sender');
    const before = s.store.records.size;
    assert.deepEqual((await s.call('alice', 'sync_record_source', 'sender', { source: registered('ghost'), expectedRowRevision: 0,
      deleted: true })).body, { error: 'invalid_request' });
    assert.equal(s.store.records.has(workspacePaths('alice', ns)('sources', 'ghost')), false);
    assert.ok(s.store.records.size <= before + 1, 'at most a cleared dirty mark changes');
    assert.equal((await s.call('alice', 'sync_record_source', 'sender', { source: registered('s'), expectedRowRevision: 0, deleted: false })).status, 200);
    assert.equal((await s.call('alice', 'sync_record_source', 'sender', { source: { ...registered('s'), rowRevision: 2, accessEpoch: 2,
      tombstoneGeneration: 2 }, expectedRowRevision: 1, deleted: true })).status, 200);
    assert.deepEqual((await s.call('alice', 'sync_record_source', 'sender', { source: registered('t'), expectedRowRevision: 0, deleted: false })).body,
      { error: 'sync_quota_exceeded' });
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- I-2

test('I-2 header-only uploads hold no global slot, time out at the first byte and put the account in a cool-down', async () => {
  const s = await syncService({ limits: { maxConcurrentUploads: 1, uploadFirstByteMs: 400, uploadFailureCooldownMs: 60_000 } });
  try {
    for (const owner of ['alice', 'bob', 'carol']) await s.scope(owner, 'one');
    // Raw HTTP clients that send the headers and never a body byte.
    const stalled = ['alice', 'bob'].map((owner) => new Promise((resolve, reject) => {
      const request = httpRequest(s.origin + '/v0/sync-original', { method: 'POST', headers: s.originalHeaders(owner, 'one') }, (response) => {
        let text = '';
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, json: async () => JSON.parse(text) }));
      });
      request.on('error', reject);
      request.flushHeaders();
    }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual((await s.upload('carol', 'one')).body, { result: { phase: 'uploaded' } }, 'two header-only uploads block nobody');
    for (const response of await Promise.all(stalled)) {
      assert.equal(response.status, 408);
      assert.deepEqual(await response.json(), { error: 'upload_too_slow' });
    }
    assert.deepEqual((await s.upload('alice', 'one')).body, { error: 'rate_limited' }, 'cool-down after a failed upload');
    assert.equal(files(s.root, (name) => name.startsWith('.upload-')).length, 0);
  } finally { await s.close(); }

  let now = 1_000_000;
  const mismatch = await syncService({ now: () => now, limits: { uploadFailureCooldownMs: 60_000 } });
  try {
    await mismatch.scope('alice', 'one');
    assert.deepEqual((await mismatch.upload('alice', 'one', Buffer.from('tampered original bytes!'))).body, { error: 'sync_original_mismatch' });
    assert.deepEqual((await mismatch.upload('alice', 'one')).body, { error: 'rate_limited' });
    now += 60_001;
    assert.equal((await mismatch.upload('alice', 'one')).status, 200);
  } finally { await mismatch.close(); }
});

// ---------------------------------------------------------------- M-3

test('M-3 receive marks before it commits, marks are per request, fresh marks wait, and the cache fills only after deletion', async () => {
  let now = 1_000_000;
  let failRetain = 0;
  const s = await syncService({ now: () => now, limits: { markGraceMs: 300_000 }, originalsOverride: (base) => ({ ...base,
    retainSource: async (...args) => {
      if (failRetain > 0) { failRetain--; throw Object.assign(new Error('EIO'), { code: 'EIO' }); }
      return base.retainSource(...args);
    } }) });
  try {
    await s.scope('alice', 'one');
    assert.equal((await s.upload('alice', 'one')).status, 200);
    await s.call('alice', 'sync_activate_original', 'sender', { scopeId: 'one', sourceId: 's' });
    // Correction whose file clean-up fails, then a receive whose inline clean-up also fails:
    // both marks stay.
    failRetain = 2;
    assert.notEqual((await s.call('alice', 'sync_record_source', 'sender', { source: { ...registered(), rowRevision: 2, contentRevision: 2,
      contentDigest: sha('corrected') }, expectedRowRevision: 1, deleted: false })).status, 200);
    s.store.writes.length = 0;
    await s.call('alice', 'sync_receive', 'recipient', { scopeId: 'one' });
    const order = s.store.writes.map((write) => (write.path.startsWith('syncDirty/') ? write.op + ':mark'
      : write.path.split('/').at(-2) === 'selectedSync' ? write.op + ':scope' : null)).filter(Boolean);
    assert.equal(order[0], 'set:mark', 'receive marks before its purging commit: ' + order.join(','));
    assert.ok(order.indexOf('set:scope') > order.indexOf('set:mark'));
    // Marks carry a per-request key.
    const marks = () => [...s.store.records.keys()].filter((path) => path.startsWith('syncDirty/'));
    assert.equal(marks().length, 2, 'one mark per request that could not finish');
    // Fresh marks are left for the in-flight request.
    await s.routes.reconcile({ full: false });
    assert.equal(marks().length, 2);
    assert.equal(files(s.root).length, 1);
    now += 300_001;
    failRetain = 1; // the first deletion attempt in this run fails; a later one must not be skipped by the cache
    await s.routes.reconcile({ full: true });
    assert.equal(files(s.root).length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-5 and auth_time

test('M-5 device revocation deletes the secret first and writes an audit log', async () => {
  const events = [];
  const s = await syncService({ log: (event) => events.push(event) });
  try {
    await s.scope('alice', 'one');
    s.store.writes.length = 0;
    assert.equal((await s.call('alice', 'sync_revoke_device', 'sender')).status, 200);
    const first = s.store.writes.findIndex((write) => write.op === 'delete' && write.path.split('/').at(-2) === 'syncDeviceSecrets');
    const scopeWrite = s.store.writes.findIndex((write) => write.path.split('/').at(-2) === 'selectedSync');
    assert.ok(first >= 0 && first < scopeWrite, 'secret deleted before scopes change');
    const audit = events.find((event) => event.event === 'sync_device_revoked');
    assert.equal(audit.scopes, 1);
    assert.equal(typeof audit.at, 'string');
    assert.equal(JSON.stringify(audit).includes('alice'), false, 'the audit log holds no account ID');
  } finally { await s.close(); }
});

test('auth_time in the future does not count as a recent sign-in', async () => {
  const s = await syncService({ authTimeSec: () => 1_000 + 3_600 }); // clock is 1,000 s
  try {
    await s.call('alice', 'sync_register_device', 'phone');
    s.secrets.delete('alice/phone');
    assert.deepEqual((await s.call('alice', 'sync_rotate_device_secret', 'phone')).body, { error: 'recent_login_required' });
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-4

test('M-4 upload pacing limits are configurable', () => {
  const base = { MEMOED_AUTHORITY_HOST: '127.0.0.1', MEMOED_AUTHORITY_PORT: '2630', MEMOED_FIREBASE_PROJECT_ID: 'memoed-synthetic-test',
    GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/x', MEMOED_APP_CHECK_APP_IDS: '1:111:android:abc123',
    MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=1:111:android:abc123=' + 'ab'.repeat(32), MEMOED_SYNC_ORIGINALS_DIR: '/data',
    MEMOED_POLICY_CATALOG_FILE: '/p.json', MEMOED_POLICY_CATALOG_SHA256: 'a'.repeat(64) };
  // 131,072 B/s only fits the 600 s request limit with a smaller upload cap (fourth review, M-5).
  const config = readServeConfig({ ...base, MEMOED_SYNC_UPLOAD_IDLE_MS: '20000', MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND: '131072',
    MEMOED_SYNC_UPLOAD_FIRST_BYTE_MS: '3000', MEMOED_SYNC_UPLOAD_FAILURE_COOLDOWN_MS: '90000', MEMOED_SYNC_MAX_UPLOAD_BYTES: '50000000' });
  assert.deepEqual(config.syncLimits, { maxUploadBytes: 50_000_000, uploadIdleMs: 20_000, uploadMinBytesPerSecond: 131_072,
    uploadFirstByteMs: 3_000, uploadFailureCooldownMs: 90_000 });
  assert.throws(() => readServeConfig({ ...base, MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND: '0' }), { field: 'MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND' });
});
