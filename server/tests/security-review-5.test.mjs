// Regression tests for the fifth server security review (C-1, m-1..m-5, revocation hash).
// Synthetic data only; no Google endpoint is called.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { workspacePaths } from '../src/authority.mjs';
import { createOriginalStore } from '../src/original-store.mjs';
import { installCrashHandlers } from '../src/serve.mjs';
import { revokedPayloadSha256 } from '../src/sync-routes.mjs';
import { bytes, files, freshRoot, ns, sha, syncService } from './sync-service.mjs';

const fixture = fileURLToPath(new URL('./sync-service.mjs', import.meta.url));
const syncDirty = (store) => [...store.records.keys()].filter((path) => path.startsWith('syncDirty/'));

function abortAfterFirstByte(s, owner, scopeId) {
  return new Promise((resolve) => {
    const request = httpRequest(s.origin + '/v0/sync-original', { method: 'POST', headers: s.originalHeaders(owner, scopeId) });
    request.on('error', () => resolve());
    request.on('response', (reply) => { reply.resume(); reply.on('end', resolve); });
    request.write(bytes.subarray(0, 4));
    setTimeout(() => request.destroy(), 20); // the first chunk reaches the server, then the client is gone
  });
}

// ---------------------------------------------------------------- C-1

test('C-1 a disconnect right after the first byte does not crash the service and frees slots and temporaries', () => {
  // Run in a child process: an unhandled 'error' would kill it, which the parent observes.
  const script = `
    import { request as httpRequest } from 'node:http';
    import { bytes, files, syncService } from ${JSON.stringify(fixture)};
    // statfs/mkdir on a busy disk: the disconnect lands between the first chunk and the pipeline.
    const s = await syncService({ originalsOverride: (base) => ({ ...base,
      write: async (...args) => { await new Promise((resolve) => setTimeout(resolve, 100)); return base.write(...args); } }) });
    await s.scope('alice', 'one');
    for (let attempt = 0; attempt < 5; attempt++) {
      await new Promise((resolve) => {
        const request = httpRequest(s.origin + '/v0/sync-original', { method: 'POST', headers: s.originalHeaders('alice', 'one') });
        request.on('error', () => resolve());
        request.on('response', (reply) => { reply.resume(); reply.on('end', resolve); });
        request.write(bytes.subarray(0, 4));
        setTimeout(() => request.destroy(), 20);
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await s.upload('alice', 'one');
    const leftovers = files(s.root, (name) => name.startsWith('.upload-')).length;
    console.log(JSON.stringify({ alive: true, after: after.body, leftovers }));
    await s.close();
    process.exit(0);
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(run.status, 0, 'service process died: ' + run.stderr.slice(-800));
  const result = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(result.alive, true);
  assert.equal(result.leftovers, 0);
  // Five near-empty aborts trigger the short abort cool-down (m-2), or the upload succeeds.
  assert.ok(result.after.result?.phase === 'uploaded' || result.after.error === 'rate_limited', JSON.stringify(result.after));
});

test('C-1 the process safety net logs an uncaught exception and shuts down cleanly', async () => {
  const events = [];
  let closed = 0;
  let exitCode;
  const handlers = installCrashHandlers({ log: (event) => events.push(event), close: async () => { closed++; },
    exit: (code) => { exitCode = code; }, register: () => {} });
  await handlers.onUncaught(Object.assign(new Error('boom with a secret'), { code: 'ERR_STREAM_DESTROYED' }));
  assert.equal(closed, 1);
  assert.equal(exitCode, 1);
  // Sixth review (M-1) adds the handler origin and the error name.
  assert.deepEqual(Object.keys(events[0]).sort(), ['at', 'error', 'event', 'name', 'origin']);
  assert.equal(events[0].event, 'uncaught_exception');
  assert.equal(events[0].error, 'ERR_STREAM_DESTROYED');
  assert.equal(JSON.stringify(events).includes('secret'), false);
});

// ---------------------------------------------------------------- m-1

test('m-1 revocation records are skipped by device revocation and are not reported as revoked scopes', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    await s.scope('alice', 'two');
    await s.call('alice', 'sync_revoke', 'sender', { scopeId: 'one' });
    const revoked = await s.call('alice', 'sync_revoke_device', 'sender');
    assert.deepEqual(revoked.body.result.scopes, ['two']);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- m-2

test('m-2 repeated near-empty aborts put the account in a short cool-down', async () => {
  const s = await syncService({ limits: { uploadAbortStreak: 3, uploadAbortCooldownMs: 30_000 } });
  try {
    await s.scope('alice', 'one');
    for (let attempt = 0; attempt < 3; attempt++) {
      await abortAfterFirstByte(s, 'alice', 'one');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual((await s.upload('alice', 'one')).body, { error: 'rate_limited' });
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- m-3

test('m-3 the store keeps upload_aborted when the body is destroyed with it', async () => {
  const originals = await createOriginalStore({ root: freshRoot() });
  const body = new Readable({ read() {} });
  body.push(Buffer.alloc(4));
  setTimeout(() => body.destroy(Object.assign(new Error('upload_aborted'), { code: 'upload_aborted' })), 50);
  await assert.rejects(originals.write({ ownerId: 'alice', workspaceId: 'w', sourceId: 's', scopeId: 'scope',
    version: { rowRevision: 1, contentRevision: 1, sourceEpoch: 1 }, sha256: 'a'.repeat(64) }, body, { bytes: 100 }),
  { code: 'upload_aborted' });
});

// ---------------------------------------------------------------- m-5

test('m-5 a failed recordUpload keeps an already active file and the reconciler removes only unrecorded files', async () => {
  let failRemove = false;
  const s = await syncService({ originalsOverride: (base) => ({ ...base,
    remove: async (target) => { if (failRemove) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return base.remove(target); } }) });
  try {
    await s.scope('alice', 'one');
    assert.equal((await s.upload('alice', 'one')).status, 200);
    await s.call('alice', 'sync_activate_original', 'sender', { scopeId: 'one', sourceId: 's' });
    s.failRecordUpload = true;
    assert.notEqual((await s.upload('alice', 'one')).status, 200);
    assert.equal(files(s.root).length, 1, 'the active file stays');

    // A new, unrecorded upload whose clean-up fails is left to the reconciler.
    await s.scope('alice', 'two');
    failRemove = true;
    assert.notEqual((await s.upload('alice', 'two')).status, 200);
    failRemove = false;
    s.failRecordUpload = false;
    assert.equal(files(s.root).length, 2);
    assert.equal(syncDirty(s.store).length, 1);
    await s.routes.reconcile({ full: false });
    assert.equal(files(s.root).length, 1, 'only the pending (unrecorded) file is removed');
    assert.equal(syncDirty(s.store).length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- revocation payload hash

test('a revocation record does not keep the payload hash', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    const original = s.store.records.get(workspacePaths('alice', ns)('selectedSync', 'one')).payloadSha256;
    await s.call('alice', 'sync_revoke', 'sender', { scopeId: 'one' });
    const record = s.store.records.get(workspacePaths('alice', ns)('selectedSync', 'one'));
    assert.notEqual(record.payloadSha256, original);
    assert.equal(record.payloadSha256, revokedPayloadSha256);
    assert.equal(revokedPayloadSha256, sha('memoed-sync-revoked@1'));
  } finally { await s.close(); }
});
