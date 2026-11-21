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
    let receive = createProtectedSyncReceiver({store, wasm, scope, clock: () => 25});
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
    receive = createProtectedSyncReceiver({store, wasm, scope, clock: () => 25});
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
    return {passed: 1, failed: 0, activated: true, reopened: true, purged: true, staleReplayRejected: true};
  } finally {
    store.close();
  }
}
