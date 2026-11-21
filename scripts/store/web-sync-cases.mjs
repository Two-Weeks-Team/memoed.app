// Synthetic wire input with actual WASM, encrypted IndexedDB and device-specific scope.
import {openProtectedStore, createProtectedSyncReceiver} from '../../adapters/web/store/protected-store.mjs';
import {digest, utf8} from '../../adapters/web/store/key-store.mjs';
import init, * as wasm from '../../target/web-pkg/memoed_wasm.js';

const check = (condition, reason) => { if (!condition) throw Error(reason); };

async function rejects(action, code) {
  try {
    await action();
  } catch (error) {
    check(error.message === code, `unexpected error ${error.message}`);
    return;
  }
  throw Error(`expected ${code}`);
}

export async function syncCases() {
  await init();
  const ownerId = 'owner-synthetic';
  const database = 'memoed-sync-' + crypto.randomUUID();
  const scope = {ownerId, workspaceId: 'w', scopeId: 'selection', senderDeviceId: 'a', recipientDeviceId: 'b'};
  const source = {sourceId: 's', version: {rowRevision: 1, contentRevision: 1, sourceEpoch: 1}};
  const original = utf8.encode('확인한 원본');
  const sha256 = await digest(original);
  const payloadJson = JSON.stringify({
    schemaVersion: 1, policyVersion: 'memoed-transfer@1', ownerId, purpose: 'sync', sources: [source],
    collections: [{id: 'c', body: '선택한 컬렉션', sources: [source]}],
    excerpts: [], originals: [{source, originalSha256: sha256, bytes: original.length,
      prepared: {sha256, bytes: original.length, mime: 'text/plain', metadataPolicy: 'memoed-export@1'}}],
  });
  const publication = {receiptId: 'committed', sequence: 2, consentEpoch: 1, payloadJson};
  const initial = {
    scope, sequence: 3, observedAtMs: 22, sync: true, consentEpoch: 1,
    payloadSha256: await digest(utf8.encode(payloadJson)), commit: {receiptId: 'committed', sequence: 2},
    sources: [{source, status: 'active', excerptAllowed: true, original: 'uploaded'}],
  };
  const active = structuredClone(initial);
  active.sequence = 4;
  active.sources[0].original = 'active';
  let store = await openProtectedStore({database, ownerId});
  try {
    let receive = createProtectedSyncReceiver({
      store, wasm, scope, clock: () => 25, generation: await store.generation(),
    });
    const request = {connectedAtMs: 20, publication, sourceId: 's'};
    const staged = await receive({...request, authority: initial});
    check(staged.state === 'current' && staged.collections[0]?.id === 'c', 'published collection unavailable');
    check(staged.originals[0]?.availability === 'pending' && !staged.originalBytes, 'uploaded before activation');

    await rejects(() => receive({...request, authority: active,
      originals: [{sourceId: 's', bytes: new Uint8Array(original.length)}]}), 'SYNC_ORIGINAL_MISMATCH');
    await rejects(() => receive({...request, authority: initial}), 'stale_revision');
    const missing = await receive({...request, authority: active});
    check(missing.state === 'awaiting_original' && !missing.originalBytes, 'missing bytes published');

    const accepted = await receive({...request, authority: active, originals: [{sourceId: 's', bytes: original}]});
    check(accepted.state === 'current' && await digest(accepted.originalBytes) === sha256, 'file not verified');
    const offline = await receive({...request, authority: null});
    check(offline.state === 'offline' && !offline.collections && !offline.originalBytes, 'offline shared read');

    store.close();
    store = await openProtectedStore({database, ownerId});
    receive = createProtectedSyncReceiver({
      store, wasm, scope, clock: () => 25, generation: await store.generation(),
    });
    const reopened = await receive({...request, authority: active});
    check(reopened.state === 'current' && await digest(reopened.originalBytes) === sha256, 'authentic reopen failed');

    const corrected = structuredClone(active);
    corrected.sequence = 5;
    corrected.consentEpoch = 2;
    corrected.sources[0].source.version.rowRevision = 2;
    const stalePublication = await receive({...request, authority: corrected});
    check(stalePublication.state === 'publication_rejected' && !stalePublication.collections, 'stale payload published');
    await rejects(() => receive({...request, authority: active}), 'stale_revision');

    const deleted = structuredClone(corrected);
    deleted.sequence = 6;
    deleted.sources[0].source.version.sourceEpoch = 2;
    deleted.sources[0].status = 'deleted';
    const purged = await receive({...request, publication: null, authority: deleted});
    check(purged.state === 'unavailable' && !purged.collections && !purged.originalBytes, 'purge still visible');
    await rejects(() => receive({...request, authority: active}), 'stale_revision');
    const databaseReader = await new Promise((resolve, reject) => {
      const request = indexedDB.open(database);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const records = await new Promise((resolve, reject) => {
        const read = databaseReader.transaction('records').objectStore('records').getAll();
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      check(records.every(row => row.kind !== 'sync_original'), 'purged ciphertext remains');
      check(!JSON.stringify(records).includes('선택한 컬렉션'), 'plaintext persisted');
    } finally {
      databaseReader.close();
    }
    const fences = await syncFences({ownerId, scope, active, publication, original});
    return {passed: 1 + fences.passed, failed: fences.failed, activated: true, reopened: true,
      purged: true, staleReplayRejected: true, fences};
  } finally {
    store.close();
  }
}

async function recordsFor(database) {
  const connection = await new Promise((resolve, reject) => {
    const request = indexedDB.open(database);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const read = connection.transaction('records').objectStore('records').getAll();
      read.onsuccess = () => resolve(read.result);
      read.onerror = () => reject(read.error);
    });
  } finally {
    connection.close();
  }
}

async function syncFences({ownerId, scope, active, publication, original}) {
  const results = [];
  async function test(name, run) {
    const database = 'memoed-sync-fence-' + crypto.randomUUID();
    const store = await openProtectedStore({database, ownerId});
    try {
      const generation = await store.generation();
      const clock = () => 25;
      const receive = createProtectedSyncReceiver({store, wasm, scope, clock, generation});
      const request = {connectedAtMs: 20, authority: active, publication, sourceId: 's',
        originals: [{sourceId: 's', bytes: original}]};
      await run({store, database, receive, request, generation});
      results.push({name, passed: true});
    } catch (error) {
      results.push({name, passed: false, reason: error.message});
    } finally {
      store.close();
    }
  }

  await test('ordinary Store tombstone deletes associated Sync data and fences previously fresh snapshots', async ({store, database, receive, request}) => {
    check((await receive(request)).state === 'current', 'setup did not publish');
    await store.recover({schemaVersion: 1, policyVersion: 1, ownerId, confirmed: true, sequence: 5,
      tombstones: [{sourceId: 's', sourceEpoch: 2, contentRevision: 1, rowRevision: 2}]});
    await rejects(() => receive(request), 'SYNC_SOURCE_REMOVED');
    check((await recordsFor(database)).every(row => row.kind !== 'sync_original'), 'ordinary purge left Sync data');
  });

  await test('authority observed on a second scope closes the previous workspace sequence', async ({store, receive, request, generation}) => {
    check((await receive(request)).state === 'current', 'setup did not publish');
    const second = {...scope, scopeId: 'other-selection'};
    const secondReceiver = createProtectedSyncReceiver({store, wasm, scope: second, clock: () => 25, generation});
    const newer = structuredClone(active);
    newer.scope = second;
    newer.sequence = 5;
    newer.sources[0].status = 'deleted';
    newer.sources[0].source.version.sourceEpoch = 2;
    check((await secondReceiver({...request, authority: newer, publication: null})).state === 'unavailable',
      'other scope did not apply deletion');
    await rejects(() => receive(request), 'stale_revision');
  });

  await test('full erase prevents both old and new receiver instances from recreating an old known scope', async ({store, receive, request}) => {
    check((await receive(request)).state === 'current', 'setup did not publish');
    await store.deleteAll();
    await rejects(() => receive(request), 'STALE_WORK_GENERATION');
    const replacement = createProtectedSyncReceiver({store, wasm, scope, clock: () => 25,
      generation: await store.generation()});
    await rejects(() => replacement(request), 'SYNC_SCOPE_REMOVED');
  });

  for (const [kind, bad, code] of [
    ['original input', {originals: [{}]}, 'INVALID_SYNC_ORIGINALS'],
    ['publication shape', {publication: {receiptId: 'committed'}}, 'invalid_json'],
  ]) {
    await test('new authority survives malformed ' + kind, async ({receive, request}) => {
      check((await receive(request)).state === 'current', 'setup did not publish');
      await rejects(() => receive({...request, ...bad, authority: {...active, sequence: 5}}), code);
      await rejects(() => receive(request), 'stale_revision');
    });
  }

  await test('expiry while sealing uploads records the barrier but never commits an original', async ({store, database, request, generation}) => {
    let now = 25;
    const receive = createProtectedSyncReceiver({store, wasm, scope, clock: () => now, generation});
    const encrypt = SubtleCrypto.prototype.encrypt;
    const decoder = new TextDecoder();
    SubtleCrypto.prototype.encrypt = function(algorithm, ...arguments_) {
      const identity = JSON.parse(decoder.decode(algorithm.additionalData));
      if (identity.kind === 'sync_original') now = 6_000;
      return encrypt.call(this, algorithm, ...arguments_);
    };
    try {
      const expired = await receive(request);
      check(expired.state === 'refreshing_authority' && !expired.originalBytes, 'expired read returned data');
      const records = await recordsFor(database);
      check(records.some(row => row.kind === 'sync_state'), 'fresh authority barrier was not stored');
      check(records.every(row => row.kind !== 'sync_original'), 'expired response still wrote the original');
    } finally {
      SubtleCrypto.prototype.encrypt = encrypt;
    }
  });


  await test('a partial backup cannot pair an older protected projection with the current receipt', async ({store, database, receive, request, generation}) => {
    check((await receive(request)).state === 'current', 'setup did not publish');
    const backup = (await recordsFor(database)).find(row => row.kind === 'sync_projection');
    check(backup, 'backup fixture did not find a projection');
    const newer = structuredClone(active);
    newer.sequence = 5;
    newer.sources[0].original = 'purging';
    check((await receive({...request, authority: newer})).state === 'current', 'updated projection unavailable');

    const restoreOldProjection = async () => {
      const connection = await new Promise((resolve, reject) => {
        const request = indexedDB.open(database);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise((resolve, reject) => {
          const restore = connection.transaction('records', 'readwrite');
          restore.oncomplete = resolve;
          restore.onabort = () => reject(restore.error);
          restore.objectStore('records').put(backup, [backup.ownerId, backup.kind, backup.id]);
        });
      } finally {
        connection.close();
      }
    };
    await restoreOldProjection();
    const repaired = await receive({...request, authority: newer, sourceId: undefined});
    check(repaired.state === 'current' && repaired.originals[0].availability === 'origin_missing',
      'backup retained an older projection or blocked its rebuild');

    const peerScope = {...scope, scopeId: 'backup-peer'};
    const peer = createProtectedSyncReceiver({store, wasm, scope: peerScope, generation, clock: () => 25});
    const peerAuthority = {...newer, scope: peerScope};
    check((await peer({...request, authority: peerAuthority})).state === 'current', 'peer setup did not publish');
    await restoreOldProjection();
    const deleted = structuredClone(newer);
    deleted.sequence = 6;
    deleted.sources[0].status = 'deleted';
    deleted.sources[0].source.version.sourceEpoch = 2;
    check((await receive({...request, authority: deleted, publication: null})).state === 'unavailable',
      'a stale derived row blocked newer retirement');
    await rejects(() => peer({...request, authority: peerAuthority}), 'stale_revision');
  });

  return {passed: results.filter(result => result.passed).length,
    failed: results.filter(result => !result.passed).length, cases: results};
}
