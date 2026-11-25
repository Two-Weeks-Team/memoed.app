// Regression tests for the sixth server security review (I-1, M-1..M-5).
// Synthetic data only; no Google endpoint is called.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import test from 'node:test';

import { workspacePaths } from '../src/authority.mjs';
import { installCrashHandlers } from '../src/serve.mjs';
import { bytes, files, ns, syncService } from './sync-service.mjs';

const syncDirty = (store) => [...store.records.keys()].filter((path) => path.startsWith('syncDirty/'));

// Raw HTTP/1.1 upload over a socket, so each test controls exactly when bytes and the close arrive.
function rawUpload(s, owner, scopeId, { body = Buffer.alloc(0), bodyDelayMs = 0, closeAfterMs = null } = {}) {
  const url = new URL(s.origin);
  const headers = s.originalHeaders(owner, scopeId);
  return new Promise((resolve) => {
    const socket = connect(Number(url.port), url.hostname);
    let response = '';
    socket.on('data', (chunk) => { response += chunk; });
    socket.on('error', () => {});
    socket.on('close', () => resolve(response));
    socket.on('connect', () => {
      socket.write('POST /v0/sync-original HTTP/1.1\r\nhost: localhost\r\n'
        + Object.entries(headers).map(([key, value]) => key + ': ' + value + '\r\n').join('') + '\r\n');
      setTimeout(() => {
        if (body.length) socket.write(body);
        if (closeAfterMs !== null) setTimeout(() => socket.destroy(), closeAfterMs);
      }, bodyDelayMs);
    });
  });
}
const status = (response) => Number(/^HTTP\/1\.1 (\d{3})/u.exec(response)?.[1] ?? 0);

// ---------------------------------------------------------------- I-1

test('I-1 a connection closed right after the headers is an abort, not a slow upload', async () => {
  const s = await syncService({ limits: { uploadFirstByteMs: 2_000 } });
  try {
    await s.scope('alice', 'one');
    const started = Date.now();
    await rawUpload(s, 'alice', 'one', { closeAfterMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(Date.now() - started < 1_500, 'did not wait for the first-byte timeout');
    assert.deepEqual((await s.upload('alice', 'one')).body, { result: { phase: 'uploaded' } }, 'no cool-down after one abort');
  } finally { await s.close(); }
});

test('I-1 a complete body followed by a close before the server reads it is treated as an abort', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    await rawUpload(s, 'alice', 'one', { body: bytes, closeAfterMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(files(s.root, (name) => name.startsWith('.upload-')).length, 0);
    assert.deepEqual((await s.upload('alice', 'one')).body, { result: { phase: 'uploaded' } });
  } finally { await s.close(); }
});

test('I-1 a small complete body that arrives late is stored', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    const response = await Promise.race([rawUpload(s, 'alice', 'one', { body: bytes, bodyDelayMs: 150, closeAfterMs: 500 }),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 5_000))]);
    assert.equal(status(response), 200, response);
    assert.ok(response.includes('"phase":"uploaded"'));
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-1

test('M-1 the safety net exits 1 even when logging fails, names the origin, and does not wait forever', async () => {
  const events = [];
  let exitCode;
  const handlers = installCrashHandlers({ log: () => { throw new Error('stderr closed'); }, close: () => new Promise(() => {}),
    exit: (code) => { exitCode = code; }, register: () => {}, timeoutMs: 50 });
  await handlers.onUncaught(new TypeError('x'), 'uncaughtException');
  assert.equal(exitCode, 1);
  let second;
  const logged = installCrashHandlers({ log: (event) => events.push(event), close: async () => {},
    exit: (code) => { second = code; }, register: () => {} });
  await logged.onUncaught(new RangeError('y'), 'unhandledRejection');
  assert.equal(second, 1);
  assert.equal(events[0].origin, 'unhandledRejection');
  assert.equal(events[0].name, 'RangeError');
});

// ---------------------------------------------------------------- M-2

test('M-2 an upload is marked dirty before it writes, and an unrecorded leftover is removed by phase', async () => {
  const events = [];
  let failRemove = false;
  const s = await syncService({ log: (event) => events.push(event), originalsOverride: (base) => ({ ...base,
    remove: async (target) => { if (failRemove) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return base.remove(target); } }) });
  try {
    await s.scope('alice', 'one');
    s.store.writes.length = 0;
    assert.equal((await s.upload('alice', 'one')).status, 200);
    const marks = s.store.writes.filter((write) => write.path.startsWith('syncDirty/'));
    assert.deepEqual(marks.map((write) => write.op), ['set', 'delete']);
    assert.equal(marks[0].value.kind, 'upload');
    assert.equal(syncDirty(s.store).length, 0);

    // A pending original keeps a leftover file from a failed attempt whose clean-up failed.
    await s.scope('alice', 'two');
    s.failRecordUpload = true;
    failRemove = true;
    assert.notEqual((await s.upload('alice', 'two')).status, 200);
    failRemove = false;
    assert.equal(files(s.root).length, 2);
    // The next failed attempt finds the identical file already in place; the original is still
    // pending (unrecorded), so the file is removed rather than kept as "existing".
    assert.notEqual((await s.upload('alice', 'two')).status, 200);
    assert.equal(files(s.root).length, 1, 'only scope one keeps a file');
    s.failRecordUpload = false;

    // A failing dirty mark is logged and does not stop an upload.
    await s.scope('alice', 'three');
    s.store.onWrite = (write) => { if (write.path.startsWith('syncDirty/') && write.op === 'set') throw new Error('quota'); };
    assert.equal((await s.upload('alice', 'three')).status, 200);
    s.store.onWrite = undefined;
    assert.ok(events.some((event) => event.event === 'sync_mark_failed'));
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-3

test('M-3 the near-empty abort streak expires after its window', async () => {
  let now = 1_000_000;
  const s = await syncService({ now: () => now, limits: { uploadAbortStreak: 3, uploadAbortCooldownMs: 30_000, uploadAbortWindowMs: 60_000 } });
  try {
    await s.scope('alice', 'one');
    // Each abort is given time to finish on the server, so the next one is not refused for a busy slot.
    const abort = async () => {
      await rawUpload(s, 'alice', 'one', { body: bytes.subarray(0, 4), closeAfterMs: 30 });
      await new Promise((resolve) => setTimeout(resolve, 100));
    };
    await abort();
    await abort();
    now += 60_001; // the window passes
    await abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await s.upload('alice', 'one')).status, 200, 'expired aborts do not count');
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-4

test('M-4 an upload prepares the target once', async () => {
  let prepares = 0;
  const s = await syncService({ originalsOverride: (base) => {
    const wrapped = { ...base, prepare: async (...args) => { prepares++; return base.prepare.apply(wrapped, args); } };
    wrapped.write = (...args) => base.write.apply(wrapped, args);
    return wrapped;
  } });
  try {
    await s.scope('alice', 'one');
    assert.equal((await s.upload('alice', 'one')).status, 200);
    assert.equal(prepares, 1);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- M-5

test('M-5 reducing a scope to its revocation record advances the workspace sequence', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    const before = s.store.records.get(workspacePaths('alice', ns)()).sequence;
    await s.call('alice', 'sync_revoke', 'sender', { scopeId: 'one' });
    const revokedSequence = s.store.records.get(workspacePaths('alice', ns)()).sequence;
    const received = (await s.call('alice', 'sync_receive', 'recipient', { scopeId: 'one' })).body.result.authority;
    // revoke (+1), the purge confirmation of its pending original (+1) and the reduction (+1).
    assert.equal(revokedSequence, before + 3);
    assert.equal(received.sequence, revokedSequence);
  } finally { await s.close(); }
});
