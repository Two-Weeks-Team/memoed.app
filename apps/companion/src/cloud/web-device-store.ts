/** The web device key and its server registration (contract §4.3), kept in
 * this origin's IndexedDB. The private key is a non-extractable CryptoKey
 * stored by structured clone; its bytes are never readable by script. */
import { createDeviceKeyPair } from './web-authority.ts';

export const DEVICE_DATABASE = 'memoed-web-question-v1';
const STORE = 'device';
const RECORD = 'current';

export interface PolicyRef { id: string; digest: string }
export interface WebRegistration {
  ownerId: string; workspaceId: string; sessionId: string; requesterId: string; generation: number;
  firebaseAppId: string; authorityOrigin: string; publicKey: string;
  policies: { plan: PolicyRef; explain: PolicyRef };
}
export interface DeviceRecord { keyPair: CryptoKeyPair; registration: WebRegistration | null }

function open(database: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(STORE); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('DEVICE_STORE_BLOCKED'));
  });
}
function run<T>(db: IDBDatabase, mode: IDBTransactionMode, body: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let result: T | undefined;
    const request = body(tx.objectStore(STORE));
    if (request) request.onsuccess = () => { result = request.result; };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('DEVICE_STORE_ABORTED'));
  });
}

export async function openDeviceStore(database = DEVICE_DATABASE) {
  if (!globalThis.indexedDB || !globalThis.crypto?.subtle) throw new Error('PROTECTED_STORAGE_UNAVAILABLE');
  const db = await open(database);
  async function load(): Promise<DeviceRecord | null> {
    const record = await run<DeviceRecord>(db, 'readonly', store => store.get(RECORD) as IDBRequest<DeviceRecord>);
    if (!record?.keyPair?.privateKey || record.keyPair.privateKey.extractable) return null;
    return record;
  }
  return {
    load,
    /** The current key, creating one (unregistered) if none exists. */
    async ensureKey(): Promise<DeviceRecord> {
      const existing = await load();
      if (existing) return existing;
      const record: DeviceRecord = { keyPair: await createDeviceKeyPair(), registration: null };
      await run(db, 'readwrite', store => { store.put(record, RECORD); });
      return record;
    },
    async saveRegistration(registration: WebRegistration) {
      const existing = await load();
      if (!existing) throw new Error('DEVICE_KEY_MISSING');
      await run(db, 'readwrite', store => { store.put({ ...existing, registration }, RECORD); });
    },
    /** Forget the key and registration (the server session must be revoked separately). */
    async clear() { await run(db, 'readwrite', store => { store.delete(RECORD); }); },
    close() { db.close(); },
  };
}
