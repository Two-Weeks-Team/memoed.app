// Account-based Sync HTTP routes and the on-disk original store, on an
// in-memory authority store. Account authentication is injected here; the
// Google-provider check runs against the Auth emulator in sync.emulator tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createAuthority } from '../src/authority.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';
import { createOriginalStore } from '../src/original-store.mjs';
import { createSyncRoutes } from '../src/sync-routes.mjs';
import { createSelectedSync } from '../src/sync.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const ownerId = 'google-account';
const workspaceId = 'workspace';
const bytes = Buffer.from('synthetic original bytes', 'utf8');
const source = { sourceId: 's', version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 } };
const registered = { sourceId: 's', rowRevision: 1, contentRevision: 1, accessEpoch: 1, tombstoneGeneration: 1, contentDigest: sha(bytes) };
const payloadJson = JSON.stringify({
  schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId, purpose: 'sync',
  sources: [source], collections: [{ id: 'c', body: 'selected collection', sources: [source] }],
  excerpts: [], originals: [{ source, originalSha256: sha(bytes), bytes: bytes.length,
    prepared: { sha256: sha(bytes), bytes: bytes.length, mime: 'text/plain', metadataPolicy: 'memoed-export@1' } }],
});

const directory = mkdtempSync(join(tmpdir(), 'memoed-sync-'));
test.after(() => rmSync(directory, { recursive: true, force: true }));

function memoryStore() {
  const records = new Map();
  return { records, runTransaction: (decide) => decide({ get: async (path) => structuredClone(records.get(path) ?? null),
    set: (path, value) => records.set(path, structuredClone(value)), delete: (path) => records.delete(path) }) };
}

function files(root) {
  const found = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path); else found.push(path);
  } };
  walk(root);
  return found;
}

async function service(name) {
  const root = join(directory, name);
  mkdirSync(root, { mode: 0o700 });
  const store = memoryStore();
  const authority = createAuthority({ store, policies: [], clock: () => 25 });
  const originals = await createOriginalStore({ root });
  // The upload cool-down is shortened so the flow can retry after a deliberate mismatch.
  const routes = createSyncRoutes({ store, authority, sync: createSelectedSync({ store, clock: () => 25 }), originals,
    limits: { uploadFailureCooldownMs: 1 } });
  const accounts = new Map([['google-token', { ownerId }], ['other-token', { ownerId: 'other-account' }]]);
  const server = createAuthorityHttpServer({
    authority: { execute() { throw new Error('unexpected'); } }, authenticate() { throw new Error('unexpected'); },
    sync: { routes, async authenticateAccount({ authorization, appCheckToken }) {
      if (appCheckToken !== 'app-check') throw Object.assign(new Error('authority_denied'), { code: 'authority_denied' });
      if (authorization === 'Bearer password-token') throw Object.assign(new Error('account_required'), { code: 'account_required' });
      const account = accounts.get(authorization?.slice(7));
      if (!account) throw Object.assign(new Error('authentication_required'), { code: 'authentication_required' });
      return account;
    } },
  });
  const origin = await server.listen();
  const headers = (token = 'google-token') => ({ authorization: 'Bearer ' + token, 'x-firebase-appcheck': 'app-check' });
  // Device secrets issued at registration (sent as x-memoed-device-secret).
  const secrets = new Map();
  const secret = (deviceId) => secrets.has(deviceId) ? { 'x-memoed-device-secret': secrets.get(deviceId) } : {};
  async function call(operation, deviceId, fields = {}, token) {
    const response = await fetch(origin + '/v0/sync', { method: 'POST', headers: { ...headers(token), ...secret(deviceId),
      'content-type': 'application/json' }, body: JSON.stringify({ operation, workspaceId, deviceId, ...fields }) });
    const body = await response.json();
    if (operation === 'sync_register_device' && body.result?.deviceSecret) secrets.set(deviceId, body.result.deviceSecret);
    return { status: response.status, body };
  }
  function originalHeaders(deviceId, overrides = {}) {
    return { ...headers(overrides.token), ...secret(deviceId), 'x-memoed-workspace': workspaceId, 'x-memoed-device': deviceId,
      'x-memoed-scope': 'selection', 'x-memoed-source': 's', 'x-memoed-sha256': sha(bytes), ...overrides.headers };
  }
  async function upload(deviceId, body = bytes, overrides = {}) {
    const response = await fetch(origin + '/v0/sync-original', { method: 'POST',
      headers: { ...originalHeaders(deviceId, overrides), 'content-type': 'application/octet-stream' }, body });
    return { status: response.status, body: await response.json() };
  }
  async function download(deviceId, overrides = {}) {
    const response = await fetch(origin + '/v0/sync-original', { headers: originalHeaders(deviceId, overrides) });
    return { status: response.status, headers: response.headers,
      body: response.headers.get('content-type') === 'application/octet-stream'
        ? Buffer.from(await response.arrayBuffer()) : await response.json() };
  }
  async function prepare() {
    for (const device of ['sender', 'recipient']) assert.equal((await call('sync_register_device', device)).status, 200);
    assert.equal((await call('sync_record_source', 'sender', { source: registered, expectedRowRevision: 0, deleted: false })).status, 200);
    const approved = await call('sync_approve', 'sender', { scopeId: 'selection', recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: 'run1:dispatch', payloadJson, explicitRequest: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    assert.equal((await call('sync_publish', 'sender', { scopeId: 'selection', effectId: 'run1:dispatch', payloadJson })).status, 200);
  }
  return { root, store, origin, routes, originalHeaders, call, upload, download, prepare, close: () => server.close() };
}

test('the original store isolates by account and source, verifies size and hash, and resists path input', async () => {
  const root = join(directory, 'store');
  mkdirSync(root, { mode: 0o700 });
  const originals = await createOriginalStore({ root });
  const target = { ownerId, workspaceId, sourceId: 's', scopeId: 'scope', version: source.version, sha256: sha(bytes) };
  await originals.write(target, [bytes], { bytes: bytes.length });
  const written = files(root);
  assert.equal(written.length, 1);
  assert.equal(statSync(written[0]).mode & 0o777, 0o600);
  assert.ok(written[0].split('/').slice(-6).every((part) => /^[0-9a-f]{64}$/u.test(part)));
  await assert.rejects(originals.write({ ...target, sha256: sha('other') }, [bytes], { bytes: bytes.length }), { code: 'sync_original_mismatch' });
  await assert.rejects(originals.write(target, [bytes, bytes], { bytes: bytes.length }), { code: 'sync_original_mismatch' });
  await assert.rejects(originals.write(target, [bytes.subarray(1)], { bytes: bytes.length }), { code: 'sync_original_mismatch' });
  await assert.rejects(originals.write(target, [bytes], { bytes: 100 * 1024 * 1024 + 1 }), { code: 'invalid_request' });
  for (const unsafe of [{ sourceId: '../escape' }, { ownerId: 'a/../b' }, { scopeId: 'a/b' }, { sha256: '../../etc/passwd' },
    { workspaceId: '' }, { version: { rowRevision: 0, contentRevision: 1, sourceEpoch: 1 } }]) {
    await assert.rejects(originals.write({ ...target, ...unsafe }, [bytes], { bytes: bytes.length }), { code: 'invalid_request' });
  }
  assert.equal(files(root).length, 1, 'failed writes leave no partial file');
  const read = await originals.read(target, { bytes: bytes.length });
  assert.equal(read.size, bytes.length);
  read.stream.destroy();
  await assert.rejects(originals.read(target, { bytes: bytes.length + 1 }), { code: 'sync_original_unavailable' });
  await originals.retainSource(target, source.version);
  assert.equal(files(root).length, 1);
  await originals.retainSource(target, { ...source.version, contentRevision: 2 });
  assert.equal(files(root).length, 0);
  const shared = join(directory, 'shared-root');
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  await assert.rejects(createOriginalStore({ root: shared }), { code: 'invalid_original_store' });
  await assert.rejects(createOriginalStore({ root: 'relative' }), { code: 'invalid_original_store' });
  await assert.rejects(createOriginalStore({ root: join(directory, 'missing') }), { code: 'invalid_original_store' });
});

test('Sync routes connect the selected Sync operations for one account and its sender and recipient devices', async () => {
  const s = await service('flow');
  try {
    await s.prepare();
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).body.result.publication.payloadJson, payloadJson);
    assert.deepEqual((await s.call('sync_receive', 'sender', { scopeId: 'selection' })).body, { error: 'authority_denied' });
    assert.deepEqual((await s.call('sync_receive', 'recipient', { scopeId: 'selection' }, 'other-token')).body, { error: 'authority_denied' });
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' }, 'password-token')).status, 403);
    assert.deepEqual((await s.call('sync_receive', 'recipient', { scopeId: 'selection' }, 'password-token')).body, { error: 'account_required' });
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' }, 'unknown')).status, 401);
    assert.deepEqual((await s.call('sync_approve', 'sender', { scopeId: 'other', recipientDeviceId: 'recipient', consentEpoch: 1,
      effectId: 'run2:dispatch', payloadJson, explicitRequest: false })).body, { error: 'explicit_request_required' });
    // Client commands cannot record an upload or confirm a purge, and fields are exact.
    for (const operation of ['sync_record_upload', 'sync_confirm_purge']) {
      assert.equal((await s.call(operation, 'sender', { scopeId: 'selection', sourceId: 's' })).status, 400);
    }
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection', ownerId })).status, 400);
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection', extra: 1 })).status, 400);

    // Upload: only the sender, the declared size and hash, before activation.
    assert.deepEqual((await s.download('recipient')).body, { error: 'sync_original_unavailable' });
    assert.deepEqual((await s.upload('recipient')).body, { error: 'authority_denied' });
    assert.deepEqual((await s.upload('sender', Buffer.from('tampered original bytes!'))).body, { error: 'sync_original_mismatch' });
    assert.deepEqual((await s.upload('sender', bytes, { headers: { 'x-memoed-sha256': sha('x') } })).body, { error: 'sync_original_mismatch' });
    assert.equal((await s.upload('sender', bytes, { headers: { 'x-memoed-source': '../s' } })).status, 400);
    assert.equal((await s.upload('sender', bytes, { token: 'other-token' })).status, 403);
    assert.equal(files(s.root).length, 0);
    assert.deepEqual((await s.upload('sender')).body, { result: { phase: 'uploaded' } });
    assert.equal(files(s.root).length, 1);
    assert.deepEqual((await s.download('recipient')).body, { error: 'sync_original_unavailable' });
    assert.deepEqual((await s.call('sync_activate_original', 'sender', { scopeId: 'selection', sourceId: 's' })).body,
      { result: { phase: 'active' } });

    // Download: only the recipient of a current publication.
    const downloaded = await s.download('recipient');
    assert.equal(downloaded.status, 200);
    assert.deepEqual(downloaded.body, bytes);
    assert.equal(downloaded.headers.get('x-memoed-sha256'), sha(bytes));
    assert.deepEqual((await s.download('sender')).body, { error: 'authority_denied' });
    assert.deepEqual((await s.download('recipient', { headers: { 'x-memoed-sha256': sha('x') } })).body,
      { error: 'sync_original_unavailable' });
    assert.equal((await s.download('recipient', { token: 'other-token' })).status, 403);

    // Stop deletes the file and confirms the purge.
    const stopped = await s.call('sync_stop_original', 'sender', { scopeId: 'selection', sourceId: 's' });
    assert.deepEqual(stopped.body, { result: { phase: 'purging', purged: ['s'] } });
    assert.equal(files(s.root).length, 0);
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).body.result.authority.sources[0].original, 'removed');
    assert.deepEqual((await s.call('sync_revoke', 'sender', { scopeId: 'selection' })).body, { result: { revoked: true, purged: ['s'] } });
  } finally { await s.close(); }
});

test('the upload stores a complete original arriving in a single streamed chunk', async () => {
  const s = await service('one-chunk-stream');
  try {
    await s.prepare();
    const body = new Readable({
      read() {
        setImmediate(() => {
          this.push(bytes);
          this.complete = true;
          this.push(null);
        });
      },
    });
    body.headers = { ...s.originalHeaders('sender'),
      'content-type': 'application/octet-stream', 'content-length': String(bytes.length) };
    assert.deepEqual(await s.routes.upload({ ownerId }, body), { phase: 'uploaded' });
    assert.deepEqual((await s.call('sync_activate_original', 'sender', { scopeId: 'selection', sourceId: 's' })).body,
      { result: { phase: 'active' } });
    assert.deepEqual((await s.download('recipient')).body, bytes);
  } finally { await s.close(); }
});

test('a source correction or tombstone deletes the stored original and the purge route confirms it', async () => {
  const s = await service('tombstone');
  try {
    await s.prepare();
    await s.upload('sender');
    await s.call('sync_activate_original', 'sender', { scopeId: 'selection', sourceId: 's' });
    assert.equal(files(s.root).length, 1);
    // Correction: a new content revision invalidates the stored version.
    const corrected = await s.call('sync_record_source', 'sender', { source: { ...registered, rowRevision: 2, contentRevision: 2,
      contentDigest: sha('corrected') }, expectedRowRevision: 1, deleted: false });
    assert.equal(corrected.status, 200);
    assert.equal(files(s.root).length, 0);
    const receipt = await s.call('sync_receive', 'recipient', { scopeId: 'selection' });
    assert.equal(receipt.body.result.authority.sources[0].original, 'purging');
    assert.equal(receipt.body.result.publication, null);
    assert.deepEqual((await s.call('sync_purge_originals', 'sender', { scopeId: 'selection' })).body, { result: { purged: ['s'] } });
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).body.result.authority.sources[0].original, 'removed');
    assert.deepEqual((await s.call('sync_purge_originals', 'recipient', { scopeId: 'selection' })).body, { error: 'authority_denied' });
    // Tombstone removes everything left for the source.
    const tombstoned = await s.call('sync_record_source', 'sender', { source: { ...registered, rowRevision: 3, contentRevision: 2,
      contentDigest: sha('corrected'), accessEpoch: 2, tombstoneGeneration: 2 }, expectedRowRevision: 2, deleted: true });
    assert.equal(tombstoned.status, 200);
    assert.equal((await s.call('sync_receive', 'recipient', { scopeId: 'selection' })).body.result.authority.sources[0].status, 'deleted');
    assert.deepEqual((await s.call('sync_record_source', 'unregistered', { source: registered, expectedRowRevision: 0,
      deleted: false })).body, { error: 'authority_denied' });
    assert.equal(existsSync(s.root), true);
  } finally { await s.close(); }
});
