// I-6 on the demo Firestore emulator: deleteAfterMs documents get a TTL
// timestamp that decisions never see, the retention query finds them across
// workspaces, and the Sync scope listing pages through collection groups.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { Timestamp, getFirestore } from 'firebase-admin/firestore';

import { workspacePaths } from '../src/authority.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';
import { sweepRetention } from '../src/maintenance.mjs';

const projectId = process.env.GCLOUD_PROJECT;
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);

test('retention documents carry a TTL timestamp, are swept after deleteAfterMs, and Sync scopes page', async () => {
  const app = initializeApp({ projectId }, 'maintenance-' + randomUUID());
  const database = getFirestore(app);
  const store = createFirestoreAuthorityStore(database);
  try {
    const owner = 'owner-' + randomUUID();
    const paths = workspacePaths(owner, 'workspace');
    // Suites run concurrently on one emulator and the sweep is global, so these
    // documents expire at 1 ms, before any other suite's retention time.
    const base = 0;
    await store.runTransaction(async (tx) => {
      tx.set(paths('deviceNonces', 'old'), { usedAtMs: null, deleteAfterMs: base + 1, deleteAt: 'client value is replaced' });
      tx.set(paths('deviceNonces', 'new'), { usedAtMs: null, deleteAfterMs: base + 3 });
      tx.set(paths('scopes', 'kept'), { revoked: false });
    });
    const raw = (await database.doc(paths('deviceNonces', 'old')).get()).data();
    assert.ok(raw.deleteAt instanceof Timestamp);
    assert.equal(raw.deleteAt.toMillis(), base + 1);
    assert.equal((await database.doc(paths('scopes', 'kept')).get()).data().deleteAt, undefined);
    assert.deepEqual(await store.runTransaction((tx) => tx.get(paths('deviceNonces', 'old'))), { usedAtMs: null, deleteAfterMs: base + 1 });

    assert.ok((await store.expiredRetention('deviceNonces', base + 2, 100)).includes(paths('deviceNonces', 'old')));
    assert.ok(await sweepRetention(store, () => base + 2) >= 1);
    assert.equal((await database.doc(paths('deviceNonces', 'old')).get()).exists, false);
    assert.equal((await database.doc(paths('deviceNonces', 'new')).get()).exists, true);
    assert.equal((await database.doc(paths('scopes', 'kept')).get()).exists, true);

    const scopes = ['a', 'b', 'c'].map((scopeId) => workspacePaths(owner, 'sync:workspace')('selectedSync', scopeId));
    await store.runTransaction(async (tx) => { for (const path of scopes) tx.set(path, { scope: { ownerId: owner } }); });
    const seen = [];
    let after;
    for (;;) {
      const page = await store.listSelectedSync(2, after);
      seen.push(...page);
      if (page.length < 2) break;
      after = page.at(-1);
    }
    assert.ok(scopes.every((path) => seen.includes(path)));
    assert.equal(new Set(seen).size, seen.length);
  } finally {
    await database.terminate();
    await deleteApp(app);
  }
});
