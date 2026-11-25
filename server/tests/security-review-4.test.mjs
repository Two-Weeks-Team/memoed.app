// Regression tests for the fourth server security review (I-A..I-C, M-1..M-5).
// Synthetic data only; no Google endpoint is called. The Core projection check for
// I-A runs with the memoed-cli binary in tests/sync-revocation.core.test.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { workspacePaths } from '../src/authority.mjs';
import { retentionCollections } from '../src/maintenance.mjs';
import { createOriginalStore } from '../src/original-store.mjs';
import { readServeConfig } from '../src/serve.mjs';
import { bytes, files, freshRoot, ns, sha, syncService } from './sync-service.mjs';

const day = 86_400_000;
const syncDirty = (store) => [...store.records.keys()].filter((path) => path.startsWith('syncDirty/'));

// ---------------------------------------------------------------- I-A

test('I-A a revoked scope keeps a minimal revocation record that the recipient still receives as sync:false', async () => {
  const s = await syncService({ limits: { accountMaxScopes: 1 } });
  try {
    await s.scope('alice', 'one');
    assert.equal((await s.call('alice', 'sync_revoke', 'sender', { scopeId: 'one' })).status, 200);
    const path = workspacePaths('alice', ns)('selectedSync', 'one');
    const record = s.store.records.get(path);
    assert.equal(record.sync, false);
    assert.deepEqual(record.sources, []);
    assert.equal(record.payloadJson, null);
    assert.equal(record.collectionDependencies, null);
    assert.equal(record.deleteAfterMs, 1_000_000 + 30 * day);
    assert.equal(JSON.stringify(record).includes('memoed-transfer@1'), false, 'no manifest body remains');
    const received = await s.call('alice', 'sync_receive', 'recipient', { scopeId: 'one' });
    assert.equal(received.status, 200);
    assert.equal(received.body.result.authority.sync, false);
    assert.deepEqual(received.body.result.authority.sources, []);
    assert.equal(received.body.result.publication, null);
    // The record does not count toward accountMaxScopes and expires with the retention sweep.
    assert.equal((await s.scope('alice', 'two')).status, 200);
    assert.ok(retentionCollections.includes('selectedSync'));
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- I-B

function rawUpload(s, owner, scopeId, write) {
  return new Promise((resolve) => {
    const request = httpRequest(s.origin + '/v0/sync-original', { method: 'POST', headers: s.originalHeaders(owner, scopeId) }, (reply) => {
      reply.resume();
      reply.on('end', () => resolve(reply.statusCode));
    });
    request.on('error', () => resolve('aborted'));
    write(request);
  });
}

test('I-B a client that disconnects after the first byte frees its slot at once and is not put in the cool-down', async () => {
  const events = [];
  const s = await syncService({ log: (event) => events.push(event) });
  try {
    await s.scope('alice', 'one');
    await rawUpload(s, 'alice', 'one', (request) => {
      request.write(bytes.subarray(0, 4));
      setTimeout(() => request.destroy(), 100);
    });
    const started = Date.now();
    let result;
    do {
      await new Promise((resolve) => setTimeout(resolve, 50));
      result = await s.upload('alice', 'one');
    } while (result.body.error === 'rate_limited' && Date.now() - started < 2_000);
    assert.deepEqual(result.body, { result: { phase: 'uploaded' } }, 'account slot released, no cool-down');
    assert.equal(files(s.root, (name) => name.startsWith('.upload-')).length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- I-C

test('I-C receive writes no dirty mark for an invalid, missing or foreign scope', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    await s.call('alice', 'sync_register_device', 'other');
    s.store.writes.length = 0;
    assert.equal((await s.call('alice', 'sync_receive', 'recipient', { scopeId: 'bad scope!' })).status, 400);
    assert.equal((await s.call('alice', 'sync_receive', 'recipient', { scopeId: 'missing' })).status, 403);
    assert.equal((await s.call('alice', 'sync_receive', 'other', { scopeId: 'one' })).status, 403);
    assert.equal(s.store.writes.filter((write) => write.path.startsWith('syncDirty/')).length, 0);
    assert.equal(syncDirty(s.store).length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-1

test('M-1 a body that trickles below the minimum rate fails long before its overall deadline', async () => {
  const root = freshRoot();
  const originals = await createOriginalStore({ root });
  const total = 50_000;
  const body = new Readable({ read() {} });
  const timer = setInterval(() => body.push(Buffer.alloc(100)), 100); // 1,000 B/s
  const target = { ownerId: 'alice', workspaceId: 'w', sourceId: 's', scopeId: 'scope',
    version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 }, sha256: 'a'.repeat(64) };
  const started = Date.now();
  try {
    // Overall deadline: 300 ms + 50,000 B / 10,000 B/s = 5.3 s.
    await assert.rejects(originals.write(target, body, { bytes: total, idleMs: 300, minBytesPerSecond: 10_000 }), { code: 'upload_too_slow' });
  } finally { clearInterval(timer); }
  assert.ok(Date.now() - started < 2_500, 'failed after ' + (Date.now() - started) + ' ms');
});

// ---------------------------------------------------------------- M-2, M-3, M-4

test('M-2 concurrent approvals cannot exceed the scope cap', async () => {
  const s = await syncService({ limits: { accountMaxScopes: 1 } });
  try {
    await s.scope('alice', 'warm-up');
    await s.call('alice', 'sync_revoke', 'sender', { scopeId: 'warm-up' });
    const approvals = await Promise.all(['a', 'b', 'c'].map((scopeId) => s.call('alice', 'sync_approve', 'sender', { scopeId,
      recipientDeviceId: 'recipient', consentEpoch: 1, effectId: scopeId + ':dispatch', payloadJson: JSON.parse(JSON.stringify(
        s.payloadFor('alice'))), explicitRequest: true })));
    assert.equal(approvals.filter((approval) => approval.status === 200).length, 1);
    const usage = [...s.store.records.entries()].find(([path]) => path.startsWith('syncAccounts/'))[1];
    assert.equal(usage.scopes.length, 1);
  } finally { await s.close(); }
});

test('M-3 a device revocation removes a secret rotated while its scopes were being revoked', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    const paths = workspacePaths('alice', ns);
    s.store.onWrite = (write) => {
      // A rotation that slipped in after the first secret deletion recreates the secret.
      if (write.op === 'set' && write.path.split('/').at(-2) === 'selectedSync' && !s.store.records.has(paths('syncDeviceSecrets', 'sender'))) {
        s.store.records.set(paths('syncDeviceSecrets', 'sender'), { secretSha256: 'b'.repeat(64) });
      }
    };
    assert.equal((await s.call('alice', 'sync_revoke_device', 'sender')).status, 200);
    s.store.onWrite = undefined;
    assert.equal(s.store.records.has(paths('syncDeviceSecrets', 'sender')), false);
  } finally { await s.close(); }
});

test('M-4 a failed recordUpload removes the stored file, and marks the scope dirty if that also fails', async () => {
  let failRemove = false;
  const s = await syncService({ originalsOverride: (base) => ({ ...base,
    remove: async () => { throw new Error('remove is not the clean-up path'); },
    removeScope: async (target) => { if (failRemove) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return base.removeScope(target); } }) });
  try {
    await s.scope('alice', 'one');
    s.failRecordUpload = true;
    assert.notEqual((await s.upload('alice', 'one')).status, 200);
    assert.equal(files(s.root).length, 0);
    failRemove = true;
    s.uploadCooldownReset?.();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await s.upload('alice', 'one');
    assert.notEqual(second.status, 200);
    assert.equal(syncDirty(s.store).length, 1, 'the leftover file is handed to the reconciler');
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-5

const base = { MEMOED_AUTHORITY_HOST: '127.0.0.1', MEMOED_AUTHORITY_PORT: '2630', MEMOED_FIREBASE_PROJECT_ID: 'memoed-synthetic-test',
  GOOGLE_APPLICATION_CREDENTIALS: '/run/secrets/x', MEMOED_APP_CHECK_APP_IDS: '1:111:android:abc123',
  MEMOED_ANDROID_APPS: 'co.twoweeks.memoedagent=1:111:android:abc123=' + 'ab'.repeat(32), MEMOED_SYNC_ORIGINALS_DIR: '/data',
  MEMOED_POLICY_CATALOG_FILE: '/p.json', MEMOED_POLICY_CATALOG_SHA256: 'a'.repeat(64) };

test('M-5 upload pacing values are bounded and must fit the 600 s request limit', () => {
  assert.throws(() => readServeConfig({ ...base, MEMOED_SYNC_UPLOAD_IDLE_MS: String(2 ** 31) }), { field: 'MEMOED_SYNC_UPLOAD_IDLE_MS' });
  // 99,000,000 B at 100,000 B/s takes 990 s, over the 600 s request limit.
  assert.throws(() => readServeConfig({ ...base, MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND: '100000' }),
    { field: 'MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND' });
  assert.ok(readServeConfig({ ...base, MEMOED_SYNC_UPLOAD_MIN_BYTES_PER_SECOND: '100000', MEMOED_SYNC_MAX_UPLOAD_BYTES: '50000000' }));
  assert.ok(readServeConfig(base), 'defaults fit');
});

test('M-5 the Cloudflare snippet generator refuses overly broad prefixes', () => {
  const script = fileURLToPath(new URL('../../deploy/server/nginx/generate-cloudflare-snippets.sh', import.meta.url));
  const dir = join(freshRoot(), 'gen');
  mkdirSync(dir);
  const run = (ranges) => {
    writeFileSync(join(dir, 'list.txt'), ranges.join('\n') + '\n');
    try { execFileSync('sh', [script, join(dir, 'list.txt'), dir], { stdio: 'pipe' }); return 0; } catch (error) { return error.status; }
  };
  assert.equal(run(['173.245.48.0/20', '2400:cb00::/32']), 0);
  assert.notEqual(run(['0.0.0.0/0']), 0);
  assert.notEqual(run(['10.0.0.0/7']), 0);
  assert.notEqual(run(['::/0']), 0);
  assert.notEqual(run(['2000::/15']), 0);
  assert.notEqual(run(['1.2.3.0/33']), 0);
});
