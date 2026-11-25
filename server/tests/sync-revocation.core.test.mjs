// I-A (fourth review): after a sender revokes, the recipient's next receive still returns
// an authority with sync:false, and Core's source_sync_receive turns it into an empty
// projection. Uses the memoed-cli binary built for the integration suite.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { syncService } from './sync-service.mjs';

function core(request) {
  const binary = fileURLToPath(new URL('../../target/debug/' + (process.platform === 'win32' ? 'memoed-cli.exe' : 'memoed-cli'), import.meta.url));
  const response = JSON.parse(execFileSync(binary, { input: JSON.stringify({ schemaVersion: 1, ...request }), timeout: 5_000 }));
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.result;
}

const receive = (snapshot, watermark = null, applied = null) => core({ operation: 'source_sync_receive', input: {
  scope: snapshot.authority.scope, nowMs: 25, connectedAtMs: 24, ...snapshot, watermark, applied } });

test('a revocation reaches the recipient as sync:false and Core removes the installed projection', async () => {
  const s = await syncService();
  try {
    await s.scope('alice', 'one');
    const before = (await s.call('alice', 'sync_receive', 'recipient', { scopeId: 'one' })).body.result;
    const installed = receive(before);
    assert.equal(installed.state, 'apply_required');
    assert.equal(installed.plan.originals.length, 1);

    assert.equal((await s.call('alice', 'sync_revoke', 'sender', { scopeId: 'one' })).status, 200);
    const after = await s.call('alice', 'sync_receive', 'recipient', { scopeId: 'one' });
    assert.equal(after.status, 200, 'the recipient is told, not refused');
    assert.equal(after.body.result.authority.sync, false);
    const removed = receive(after.body.result, installed.plan.authorityWatermark, installed.plan.receipt);
    assert.equal(removed.state, 'apply_required');
    assert.deepEqual(removed.plan.collections, []);
    assert.deepEqual(removed.plan.excerpts, []);
    assert.deepEqual(removed.plan.originals, []);
  } finally { await s.close(); }
});
