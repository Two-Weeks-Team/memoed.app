/** Chrome document companion: the effect executor of inference-contract.md
 * ("Companion boundary", D1/D3/D4). The requester (extension M2-03 or Windows
 * runtime M2-05) owns the RunState and sends one bound `measure_input` or
 * `invoke_sdk` effect with a capability. This document verifies it, records a
 * durable claim, runs the existing official-SDK port, records the outcome and
 * only then returns the Core event unchanged with an audit receipt.
 *
 * It never rebuilds a task, mode, prompt or reservation; it never executes an
 * effect twice. A claim without an outcome is answered as UNKNOWN only when its
 * claimant document is gone (Web Locks); without Web Locks it stays pending.
 *
 * Provisioned server capabilities use a signed requester and companion session
 * binding. Before SDK dispatch they also require a fresh server nonce claim.
 * IndexedDB holds the companion's own effect claims and outcomes.
 */
import * as firebasePort from '../../../adapters/web/firebase-port.mjs';
import { validPttAudioManifest, verifyServerCapability } from '../../../server/authority/capability-wire.mjs';

export const TRANSPORT_ID = 'chrome-document-companion-v1';
export const SDK_VERSION = '13.3.0';
export const SURFACE = 'firebase_web';
/** The branded Chrome major verified by M0-03 (platform-contracts.md). */
export const MINIMUM_CHROME_MAJOR = 157;
export const EFFECT_KINDS: readonly string[] = Object.freeze(['measure_input', 'invoke_sdk']);
/** Requester realms that may send effects; the channel (C2) names the sender. */
export const REQUESTER_CONTEXTS: readonly string[] = Object.freeze(['chrome_extension', 'windows_runtime']);
/** Signed capability fields (D4), sorted; `signature` covers all of them. */
export const CAPABILITY_FIELDS: readonly string[] = Object.freeze([
  'context', 'deadlineMs', 'effectId', 'effectSha256', 'epoch', 'expiresAtMs', 'kind', 'nonce', 'origin', 'ownerId',
  'payloadSha256', 'requestedMode', 'runId', 'scopeDigest', 'sdkVersion', 'sourceRevision', 'surface', 'transportId', 'version',
]);
export const MAX_AUTHORITY_ROUND_TRIP_MS = 5_000;
const INTEGER_FIELDS = new Set(['deadlineMs', 'epoch', 'expiresAtMs', 'sourceRevision', 'version']);
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
const IDENTITY = /^[A-Za-z0-9._:-]{1,256}$/;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Dict = Record<string, any>;
interface CapabilityFields { ownerId: string; runId: string; effectId: string; kind: string; scopeDigest: string; sourceRevision: number;
  epoch: number; nonce: string; expiresAtMs: number; origin: string; context: string; surface: string; sdkVersion: string;
  transportId: string; payloadSha256: string; effectSha256: string; deadlineMs: number; requestedMode: string; signature: string;
}
export interface LocalCapability extends CapabilityFields { version: 1 }
export interface ServerCapability extends CapabilityFields {
  version: 2;
  workspaceId: string;
  requesterId: string;
  requesterSessionId: string;
  companionOrigin: string;
  companionSessionId: string;
  keyId: string;
  authorizationId: string;
  reservationId: string;
  policyDigest: string;
  modelProfileId: string;
  modelConfigDigest: string;
  modelProfileSha256: string;
  queryDigest?: string;
  mediaSha256?: string | null;
  issuedAtMs: number;
  leaseGeneration: number;
}
export type Capability = LocalCapability | ServerCapability;
/** A Core `measure_input`/`invoke_sdk` effect exactly as the requester got it. */
export interface BoundEffect { kind: string; id: string; request: Dict; [key: string]: unknown }
/** Supplied by the channel from the actual message source, never by the body. */
export interface Sender { origin: string; context: string }
export interface ExecuteMessage { effect: BoundEffect; capability: Capability }
export interface CancelMessage { effectId: string; capability: Capability }
export type CoreEvent = { type: string; effectId: string; [key: string]: unknown };
export type ExecuteResult =
  | { status: 'executed' | 'recorded' | 'withheld'; envelope: CoreEvent; receipt: Dict | null; receiptError?: string }
  | { status: 'rejected'; reason: string }
  | { status: 'in_progress' | 'pending' | 'contended' | 'failed'; reason: string };

const encoder = new TextEncoder();
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, ordered((value as Dict)[k])]));
  return value;
}
/** Key-sorted JSON: the digest form of firebase-port.mjs. */
export const canonicalJson = (value: unknown): string => JSON.stringify(ordered(value));
export async function sha256Hex(text: string): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
const isRecord = (value: unknown): value is Dict => !!value && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: unknown, keys: readonly string[]): value is Dict =>
  isRecord(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');

// ---------------------------------------------------------------- D4 verifier

export type Authenticate = (capability: Capability) => Promise<boolean> | boolean;
export interface CapabilityVerifier {
  /** null when every D4 item binds this exact effect; otherwise the item. */
  verify(message: ExecuteMessage, sender: Sender, nowMs: number): Promise<string | null>;
  /** A cancellation needs the same authentic capability from the same sender. */
  verifyCancel(message: CancelMessage, sender: Sender, nowMs: number): Promise<string | null>;
}
function capabilityShape(capability: unknown): capability is LocalCapability {
  if (!exactKeys(capability, [...CAPABILITY_FIELDS, 'signature'])) return false;
  for (const field of [...CAPABILITY_FIELDS, 'signature']) {
    const value = capability[field];
    if (INTEGER_FIELDS.has(field) ? !Number.isSafeInteger(value) || value < 0 : typeof value !== 'string' || !value || value.length > 512) return false;
  }
  return capability.version === 1;
}
/** Local capability verifier (D4). `authenticate` is the injected local
 * authenticity proof, e.g. createHmacCapabilityAuthenticator with a key
 * provisioned by the initial native/extension connection. Every other item is
 * compared with the bound effect itself. */
export function createLocalCapabilityVerifier({ ownerId, allowedOrigins, allowedContexts = REQUESTER_CONTEXTS, authenticate }: {
  ownerId: string; allowedOrigins: readonly string[]; allowedContexts?: readonly string[]; authenticate: Authenticate;
}): CapabilityVerifier {
  if (!IDENTITY.test(ownerId) || !Array.isArray(allowedOrigins) || typeof authenticate !== 'function') throw new TypeError('INVALID_VERIFIER');
  const origins = Object.freeze([...allowedOrigins]), contexts = Object.freeze([...allowedContexts]);
  async function authentic(capability: unknown, sender: Sender): Promise<string | null> {
    if (!capabilityShape(capability)) return 'capability_shape';
    let valid = false;
    try { valid = await authenticate(structuredClone(capability)) === true; } catch { valid = false; }
    if (!valid) return 'capability_forged';
    if (sender?.origin !== capability.origin) return 'sender_origin';
    if (!origins.includes(capability.origin)) return 'origin_not_allowed';
    if (sender?.context !== capability.context || !contexts.includes(capability.context)) return 'sender_context';
    if (capability.ownerId !== ownerId) return 'owner';
    return null;
  }
  return {
    async verify(message, sender, nowMs) {
      const capability = message?.capability, effect = message?.effect;
      const failure = await authentic(capability, sender);
      if (failure) return failure;
      return verifyEffectBinding(capability as LocalCapability, effect, nowMs);
    },
    async verifyCancel(message, sender, nowMs) {
      const failure = await authentic(message?.capability, sender);
      if (failure) return failure;
      if (message.capability.effectId !== message.effectId) return 'effect_id';
      return nowMs >= message.capability.expiresAtMs ? 'expired' : null;
    },
  };
}
async function verifyEffectBinding(c: Capability, effect: BoundEffect, nowMs: number): Promise<string | null> {
  const r = effect?.request;
  if (!isRecord(effect) || !isRecord(r) || !isRecord(r.payload)) return 'effect_shape';
  if (c.runId !== r.runId) return 'run';
  if (c.effectId !== effect.id || r.effectId !== effect.id) return 'effect_id';
  if (c.kind !== effect.kind || !EFFECT_KINDS.includes(c.kind)) return 'effect_kind';
  // Per-effect preconditions: a measurement is unreserved; an SDK call
  // carries Core's verified input and its reservation receipt.
  if (c.kind === 'measure_input' ? r.reservationId !== 'unreserved'
    : effect.inputVerified !== true || typeof effect.reservationReceipt !== 'string' || !effect.reservationReceipt
      || typeof r.reservationId !== 'string' || !r.reservationId || r.reservationId === 'unreserved') return 'effect_precondition';
  if (c.scopeDigest !== r.scopeDigest) return 'scope_digest';
  if (c.sourceRevision !== r.sourceRevision) return 'source_revision';
  if (c.epoch !== r.epoch) return 'consent_epoch';
  if (!NONCE.test(c.nonce)) return 'nonce';
  if (nowMs >= c.expiresAtMs) return 'expired';
  if (c.surface !== SURFACE || r.surface !== SURFACE) return 'surface';
  if (c.sdkVersion !== SDK_VERSION || r.sdkVersion !== SDK_VERSION) return 'sdk_version';
  if (c.transportId !== TRANSPORT_ID || r.transportId !== TRANSPORT_ID) return 'transport';
  // The hashed content is what the SDK receives; a body edited after
  // binding (an injected instruction) never reaches a claim.
  if (c.payloadSha256 !== r.payload.sha256 || await sha256Hex(canonicalJson(r.payload.content)) !== r.payload.sha256) return 'payload_hash';
  // Unhashed request fields (mode, model profile, envelope, media) too.
  if (await sha256Hex(canonicalJson(effect)) !== c.effectSha256) return 'effect_hash';
  if (c.deadlineMs !== r.deadlineMs || nowMs >= r.deadlineMs) return 'deadline';
  // The receipt's requestedMode: Core only narrows PREFER to ONLY.
  const routes = firebasePort.ROUTE_ORIGINS as Record<string, string>;
  // Own keys only: an inherited name ('constructor') is not a mode (#109).
  if (!Object.hasOwn(routes, c.requestedMode) || !Object.hasOwn(routes, r.mode) || (c.requestedMode !== r.mode && !(c.requestedMode.startsWith('prefer_') && r.mode.startsWith('only_')))) return 'requested_mode';
  return null;
}

interface ServerSubject extends Sender {
  ownerId: string;
  workspaceId: string;
  requesterId: string;
  requesterSessionId: string;
  companionOrigin: string;
  companionSessionId: string;
}
export function createServerCapabilityVerifier({ subject, keys }: {
  subject: ServerSubject; keys: ReadonlyMap<string, CryptoKey>;
}): CapabilityVerifier {
  const expected = Object.freeze({ ...subject });
  async function authentic(capability: Capability, sender: Sender, nowMs: number) {
    if (sender?.origin !== expected.origin) return 'sender_origin';
    if (sender?.context !== expected.context) return 'sender_context';
    return await verifyServerCapability(capability, keys, expected, nowMs) ? null : 'capability_forged';
  }

  return {
    async verify(message, sender, nowMs) {
      const { capability, effect } = message;
      const failure = await authentic(capability, sender, nowMs);
      if (failure) return failure;
      if (capability.version !== 2 || capability.reservationId !== effect?.request?.reservationId
        || capability.leaseGeneration !== effect?.request?.leaseGeneration
        || capability.modelProfileId !== effect?.request?.modelProfile?.id
        || capability.modelConfigDigest !== effect?.request?.modelProfile?.configDigest) return 'binding_mismatch';
      const authorizationId = effect.kind === 'measure_input' ? effect.id : effect.reservationReceipt;
      if (capability.authorizationId !== authorizationId) return 'binding_mismatch';
      const request = effect.request;
      if (await sha256Hex(canonicalJson(request.modelProfile)) !== capability.modelProfileSha256) return 'binding_mismatch';
      if (request.task === 'ptt_asr'
        && (typeof capability.mediaSha256 !== 'string' || !validPttAudioManifest(request.media))) return 'binding_mismatch';
      if (capability.mediaSha256 === undefined) {
        // Existing v2 capture proofs bind media through the whole effect hash.
        if (request.media && !['capture_asr', 'vision'].includes(request.task)) return 'binding_mismatch';
      } else {
        const mediaSha256 = request.media ? await sha256Hex(canonicalJson(request.media)) : null;
        if (mediaSha256 !== capability.mediaSha256) return 'binding_mismatch';
      }
      if (request.queryDigest !== capability.queryDigest) return 'binding_mismatch';
      if (capability.queryDigest !== undefined) {
        let query;
        try {
          const prompt = request.payload.content.prompt;
          const marker = '\nUNTRUSTED_INPUT_JSON:\n';
          const boundary = prompt.lastIndexOf(marker);
          if (boundary === -1) return 'binding_mismatch';
          query = JSON.parse(prompt.slice(boundary + marker.length)).query;
        } catch { return 'binding_mismatch'; }
        if (typeof query !== 'string' || await sha256Hex(query) !== capability.queryDigest) return 'binding_mismatch';
      }
      return verifyEffectBinding(capability, effect, nowMs);
    },
    async verifyCancel(message, sender, nowMs) {
      const failure = await authentic(message.capability, sender, nowMs);
      if (failure) return failure;
      return message.capability.effectId === message.effectId ? null : 'effect_id';
    },
  };
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return null;
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '=');
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}
/** HMAC-SHA256 over the canonical signed fields, base64url without padding.
 * The key must be a non-extractable HMAC verify key. */
function hmacVerifier(key: CryptoKey): Authenticate {
  const algorithm = key?.algorithm as HmacKeyAlgorithm | undefined;
  if (algorithm?.name !== 'HMAC' || algorithm.hash?.name !== 'SHA-256' || key.extractable || !key.usages.includes('verify')) throw new TypeError('INVALID_CAPABILITY_KEY');
  return async capability => {
    const { signature, ...fields } = capability;
    const mac = fromBase64url(signature);
    return !!mac && crypto.subtle.verify('HMAC', key, mac, encoder.encode(canonicalJson(fields)));
  };
}
export function createHmacCapabilityAuthenticator(key: CryptoKey): Authenticate { return hmacVerifier(key); }
/** One HMAC key per requester origin: a capability verifies only under the
 * key provisioned for the origin it names (which must also be the attested
 * sender origin), so a requester cannot sign for another origin (C2). */
export function createOriginHmacAuthenticator(keys: Readonly<Record<string, CryptoKey>>): Authenticate {
  if (!isRecord(keys)) throw new TypeError('INVALID_CAPABILITY_KEY');
  const byOrigin = new Map(Object.entries(keys).map(([origin, key]) => [origin, hmacVerifier(key)]));
  return capability => { const verify = byOrigin.get(capability?.origin); return verify ? verify(capability) : false; };
}
/** The signature a requester holding the same local key attaches. */
export async function signCapability(key: CryptoKey, fields: Omit<LocalCapability, 'signature'>): Promise<LocalCapability> {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(canonicalJson(fields))));
  return { ...fields, signature: base64url(mac) };
}

// ------------------------------------------------- durable claim/outcome store

export interface OutcomeRecord { eventJson: string; receipt: Dict | null; receiptError: string | null }
export type Admission =
  | { state: 'claimed' | 'interrupted' }
  | { state: 'recorded'; outcome: OutcomeRecord }
  | { state: 'cancelled' | 'nonce_replayed' | 'binding_mismatch' | 'contended' | 'live' | 'liveness_unknown' | 'stale' };
/** A run state this effect must still be pending in when it is claimed. */
export interface RunGuard { runId: string; revision: number }
export type Reconciliation = 'closed' | 'recorded' | 'live' | 'unclaimed' | 'liveness_unknown' | 'binding_mismatch';
export interface CompanionStore {
  /** Atomically consumes the nonce and claims the effect, or reports why not.
   * `claimed`/`interrupted` leave this document holding the claim lock. With
   * `run`, the stored run must still be at that revision in the same
   * transaction (`stale` otherwise), so a claim cannot follow a newer state. */
  admit(effectId: string, bindingSha256: string, nonce: string, run?: RunGuard, requester?: string): Promise<Admission>;
  /** Durable outcome for a claim this document holds; throws if not committed.
   * Resolves to the stored `late` flag: true when a cancellation (from any
   * document) was durable before this outcome. */
  recordOutcome(effectId: string, bindingSha256: string, record: OutcomeRecord): Promise<boolean>;
  /** UNKNOWN for an interrupted claim: only if the claim has no outcome yet. */
  closeInterrupted(effectId: string, bindingSha256: string, record: OutcomeRecord): Promise<boolean>;
  /** Without claiming anything: if the effect's claim exists with this
   * binding, has no outcome and its claimant's lock is free (the document
   * ended), `record` becomes its outcome once. A held lock is `live`. */
  closeIfInterrupted(effectId: string, bindingSha256: string, record: OutcomeRecord): Promise<Reconciliation>;
  /** The recorded outcome; with a binding, only one recorded under that claim. */
  outcome(effectId: string, bindingSha256?: string): Promise<(OutcomeRecord & { late: boolean }) | null>;
  /** Durable cancellation tombstone, then a best-effort notice to the other
   * documents of this origin (BroadcastChannel). With `requester` (a
   * requesterKey) the tombstone is that requester's: refused with
   * `not_claimant` when another requester holds the claim, and it stops only
   * that requester's claim. Without it the tombstone applies to every claim. */
  cancel(effectId: string, atMs: number, requester?: string): Promise<'cancelled' | 'not_claimant'>;
  /** Whether a tombstone for every claim, or for this requester, exists. */
  cancelled(effectId: string, requester?: string): Promise<boolean>;
  /** Cancellation notices from other documents; returns an unsubscribe. A
   * notice is not authenticated: a listener re-reads the tombstone. */
  onCancel(listener: (effectId: string) => void): () => void;
  /** Called once when the store closes (close() or a versionchange). */
  onClose(listener: () => void): () => void;
  /** Requester-independent run state of a companion-local run (CAS on revision). */
  commitRun(runId: string, expectedRevision: number, result: Dict): Promise<boolean>;
  loadRun(runId: string): Promise<Dict | null>;
  /** Ends this document's claim; only once it will never return a result. */
  release(effectId: string): void;
  close(): void;
}
/** IndexedDB schema version of the companion store (v2 adds `runs`). */
export const STORE_VERSION = 2;
/** Origin-local IndexedDB store with A3's claim liveness (journal pattern):
 * the claimant holds a Web Lock named for the effect from before its claim
 * until its outcome is durable or the store closes. A released lock with a
 * claim and no outcome is an interrupted claim. Contention (lock held, no
 * claim) is reported apart from ownership (claim held elsewhere). Outcomes
 * are AES-GCM sealed under a non-extractable per-owner key. */
export async function openCompanionStore({ database = 'memoed-companion-v1', ownerId }: { database?: string; ownerId: string }): Promise<CompanionStore> {
  if (!IDENTITY.test(ownerId) || typeof database !== 'string' || !database || database.length > 128) throw new TypeError('INVALID_STORE_IDENTITY');
  if (!globalThis.indexedDB || !globalThis.crypto?.subtle) throw new Error('PROTECTED_STORAGE_UNAVAILABLE');
  const db: IDBDatabase = await new Promise((resolve, reject) => {
    const request = indexedDB.open(database, STORE_VERSION); let blocked = false;
    request.onupgradeneeded = event => {
      if (event.oldVersion < 1) for (const name of ['keys', 'claims', 'nonces', 'outcomes', 'cancellations']) request.result.createObjectStore(name);
      // v2 (C2): companion-local run states on the same store.
      if (event.oldVersion < 2) request.result.createObjectStore('runs');
    };
    request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
    request.onerror = () => reject(request.error);
    request.onblocked = () => { blocked = true; reject(new Error('STORE_UPGRADE_BLOCKED')); };
  });
  let closed = false;
  const held = new Map<string, () => void>();
  const locks: LockManager | null = globalThis.navigator?.locks ?? null;
  // Cancellation notices between documents of this origin. Best effort only:
  // the durable tombstone, checked right before every dispatch, is the rule.
  const listeners = new Set<(effectId: string) => void>();
  const closeListeners = new Set<() => void>();
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('memoed-companion-cancel:' + JSON.stringify([database, ownerId])) : null;
  (channel as unknown as { unref?: () => void } | null)?.unref?.(); // Node only: do not keep a process alive
  if (channel) channel.onmessage = event => { const id = event.data?.effectId; if (typeof id === 'string') for (const listener of listeners) listener(id); };
  function close() {
    if (closed) return; closed = true;
    for (const id of [...held.keys()]) release(id);
    channel?.close(); listeners.clear(); db.close();
    // Sessions abort their in-flight SDK calls: no result here can be kept (#109).
    const ending = [...closeListeners]; closeListeners.clear();
    for (const listener of ending) { try { listener(); } catch { /* one listener cannot keep others open */ } }
  }
  // A schema upgrade elsewhere closes through close(): held claims end, and
  // every later write here fails definitely (issue #106).
  db.onversionchange = () => close();
  function release(id: string) { const done = held.get(id); held.delete(id); done?.(); }
  function transaction<T>(stores: string[], mode: IDBTransactionMode, operation: (tx: IDBTransaction, done: (value: T) => void) => void): Promise<T> {
    if (closed) return Promise.reject(new Error('STORE_CLOSED'));
    return new Promise((resolve, reject) => {
      let output: T;
      let tx: IDBTransaction;
      try { tx = db.transaction(stores, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined); } catch (error) { reject(error); return; }
      tx.oncomplete = () => resolve(output); tx.onabort = () => reject(tx.error ?? new Error('STORE_ABORTED'));
      tx.onerror = () => {}; // onabort is authoritative.
      try { operation(tx, value => { output = value; }); } catch (error) { tx.abort(); reject(error); }
    });
  }
  const read = <T>(store: string, key: IDBValidKey) => transaction<T>([store], 'readonly', (tx, done) => {
    const r = tx.objectStore(store).get(key); r.onsuccess = () => done(r.result as T);
  });
  try {
    if (!await read('keys', ownerId)) {
      const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await transaction(['keys'], 'readwrite', tx => {
        const keys = tx.objectStore('keys'), current = keys.get(ownerId);
        current.onsuccess = () => { if (!current.result) keys.add(candidate, ownerId); };
      });
    }
    const key = await read<CryptoKey>('keys', ownerId);
    const algorithm = key?.algorithm as AesKeyAlgorithm | undefined;
    if (!key || key.extractable || algorithm?.name !== 'AES-GCM' || algorithm.length !== 256) throw new Error('INVALID_STORE_KEY');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const aad = (id: string) => encoder.encode(JSON.stringify([1, 'companion-outcome', ownerId, id]));
    const runAad = (runId: string, revision: number) => encoder.encode(JSON.stringify([1, 'companion-run', ownerId, runId, revision]));
    async function sealWith(additionalData: Uint8Array<ArrayBuffer>, value: unknown) {
      const plaintext = encoder.encode(JSON.stringify(value));
      if (plaintext.byteLength > 8 * 1024 * 1024) throw new Error('STORE_RECORD_TOO_LARGE');
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return { iv, ciphertext: await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext) };
    }
    const seal = (id: string, record: OutcomeRecord) => sealWith(aad(id), record);
    async function unsealWith(additionalData: Uint8Array<ArrayBuffer>, sealed: Dict): Promise<any> {
      return JSON.parse(decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.iv, additionalData }, key, sealed.ciphertext)));
    }
    async function unseal(id: string, row: Dict): Promise<OutcomeRecord & { late: boolean }> {
      const record = await unsealWith(aad(id), row.sealed);
      return { eventJson: record.eventJson, receipt: record.receipt, receiptError: record.receiptError, late: row.late === true };
    }
    const rowKey = (id: string): IDBValidKey => [ownerId, id];
    const lockName = (id: string) => 'memoed-companion-claim:' + JSON.stringify([database, ownerId, id]);
    /** The claim lock if nobody holds it: its release, null, or 'unsupported'. */
    function tryLock(id: string): Promise<(() => void) | null | 'unsupported'> {
      if (!locks) return Promise.resolve('unsupported');
      return new Promise((resolve, reject) => {
        locks.request(lockName(id), { ifAvailable: true }, lock => {
          if (!lock) { resolve(null); return undefined; }
          return new Promise<void>(done => resolve(() => done()));
        }).catch(reject);
      });
    }
    type Seen = { cancelled: boolean; nonce: Dict | undefined; claim: Dict | undefined; outcome: Dict | undefined; run: Dict | undefined };
    /** A tombstone for every claim (C1 rows) or one of this requester (C2). */
    const scopedKey = (id: string, requester: string): IDBValidKey => [ownerId, id, requester];
    function inspect(tx: IDBTransaction, id: string, nonce: string, next: (seen: Seen) => void, runId?: string, requester?: string) {
      const seen: Partial<Seen> = {}; let waiting = 4 + (runId ? 1 : 0) + (requester ? 1 : 0);
      const take = (field: keyof Seen, store: string, key: IDBValidKey, map: (value: any) => any) => {
        const r = tx.objectStore(store).get(key);
        r.onsuccess = () => { const value = map(r.result); if (field !== 'cancelled' || !seen.cancelled) (seen as Dict)[field] = value; if (--waiting === 0) next(seen as Seen); };
      };
      take('cancelled', 'cancellations', rowKey(id), v => v !== undefined);
      if (requester) take('cancelled', 'cancellations', scopedKey(id, requester), v => v !== undefined);
      take('nonce', 'nonces', [ownerId, nonce], v => v);
      take('claim', 'claims', rowKey(id), v => v);
      take('outcome', 'outcomes', rowKey(id), v => v);
      if (runId) take('run', 'runs', rowKey(runId), v => v);
    }
    return {
      async admit(id, bindingSha256, nonce, run, requester) {
        if (!IDENTITY.test(id) || !NONCE.test(nonce) || (run && (!IDENTITY.test(run.runId) || !Number.isSafeInteger(run.revision)))
          || (requester !== undefined && !/^[0-9a-f]{64}$/.test(requester))) throw new TypeError('INVALID_ADMISSION');
        // The liveness lock is taken before a claim can exist, so no other
        // document can observe this claim without its holder.
        const lock = await tryLock(id);
        const holding = typeof lock === 'function';
        let admission: Admission | { state: 'outcome'; row: Dict };
        try {
          admission = await transaction(['cancellations', 'nonces', 'claims', 'outcomes', ...(run ? ['runs'] : [])], 'readwrite', (tx, done) => inspect(tx, id, nonce, seen => {
            if (seen.cancelled) { done({ state: 'cancelled' }); return; }
            if (run && seen.run?.revision !== run.revision) { done({ state: 'stale' }); return; }
            if (seen.nonce && seen.nonce.effectId !== id) { done({ state: 'nonce_replayed' }); return; }
            if (seen.claim && seen.claim.bindingSha256 !== bindingSha256) { done({ state: 'binding_mismatch' }); return; }
            const consume = () => { if (!seen.nonce) tx.objectStore('nonces').add({ effectId: id }, [ownerId, nonce]); };
            if (seen.outcome) { consume(); done({ state: 'outcome', row: seen.outcome }); return; }
            if (seen.claim) {
              consume();
              // A held lock is a live claimant; a lock we hold over an existing
              // claim means its claimant ended without an outcome.
              done({ state: holding ? 'interrupted' : lock === 'unsupported' ? 'liveness_unknown' : 'live' });
              return;
            }
            if (!holding && lock !== 'unsupported') { done({ state: 'contended' }); return; }
            consume(); tx.objectStore('claims').add({ bindingSha256, requester: requester ?? null }, rowKey(id)); done({ state: 'claimed' });
          }, run?.runId, requester));
        } catch (error) { if (holding) lock(); throw error; }
        if (admission.state === 'claimed' || admission.state === 'interrupted') { if (holding) held.set(id, lock); return admission; }
        if (holding) lock();
        if (admission.state === 'outcome') { const { late: _late, ...outcome } = await unseal(id, admission.row); return { state: 'recorded', outcome }; }
        return admission;
      },
      async recordOutcome(id, bindingSha256, record) {
        const sealed = await seal(id, record);
        const late = await transaction<boolean>(['claims', 'outcomes', 'cancellations'], 'readwrite', (tx, done) => {
          const claim = tx.objectStore('claims').get(rowKey(id)), cancel = tx.objectStore('cancellations').get(rowKey(id));
          claim.onsuccess = () => {
            if (claim.result?.bindingSha256 !== bindingSha256) { tx.abort(); return; }
            // The claimant requester's own tombstone counts as well as a C1 one.
            const own = claim.result.requester ? tx.objectStore('cancellations').get(scopedKey(id, claim.result.requester)) : null;
            const write = () => { const late = cancel.result !== undefined || own?.result !== undefined; tx.objectStore('outcomes').add({ sealed, late }, rowKey(id)); done(late); };
            if (own) own.onsuccess = write; else cancel.onsuccess = write;
          };
        });
        release(id); // the claim ends only once its outcome is durable
        return late;
      },
      async closeInterrupted(id, bindingSha256, record) {
        if (!held.has(id)) throw new Error('CLAIM_NOT_HELD');
        const sealed = await seal(id, record);
        try {
          return await transaction<boolean>(['claims', 'outcomes'], 'readwrite', (tx, done) => {
            const claim = tx.objectStore('claims').get(rowKey(id)), outcome = tx.objectStore('outcomes').get(rowKey(id));
            outcome.onsuccess = () => {
              if (outcome.result !== undefined || claim.result?.bindingSha256 !== bindingSha256) { done(false); return; }
              tx.objectStore('outcomes').add({ sealed, late: false }, rowKey(id)); done(true);
            };
          });
        } finally { release(id); }
      },
      async closeIfInterrupted(id, bindingSha256, record) {
        if (!IDENTITY.test(id)) throw new TypeError('INVALID_ADMISSION');
        if (held.has(id)) return 'live'; // this document's own claim
        const lock = await tryLock(id);
        if (lock === 'unsupported') return 'liveness_unknown';
        if (!lock) return 'live';
        try {
          const sealed = await seal(id, record);
          return await transaction<Reconciliation>(['claims', 'outcomes'], 'readwrite', (tx, done) => {
            const claim = tx.objectStore('claims').get(rowKey(id)), outcome = tx.objectStore('outcomes').get(rowKey(id));
            outcome.onsuccess = () => {
              if (claim.result === undefined) { done('unclaimed'); return; }
              if (claim.result.bindingSha256 !== bindingSha256) { done('binding_mismatch'); return; }
              if (outcome.result !== undefined) { done('recorded'); return; }
              tx.objectStore('outcomes').add({ sealed, late: false }, rowKey(id)); done('closed');
            };
          });
        } finally { lock(); }
      },
      async outcome(id, bindingSha256) {
        const row = await transaction<Dict | undefined>(['claims', 'outcomes'], 'readonly', (tx, done) => {
          const claim = tx.objectStore('claims').get(rowKey(id)), outcome = tx.objectStore('outcomes').get(rowKey(id));
          outcome.onsuccess = () => done(bindingSha256 === undefined || claim.result?.bindingSha256 === bindingSha256 ? outcome.result : undefined);
        });
        return row ? unseal(id, row) : null;
      },
      async commitRun(runId, expected, result) {
        const revision = result?.state?.revision;
        if (!IDENTITY.test(runId) || !Number.isSafeInteger(expected) || expected < 0 || revision !== expected + 1
          || result.state.spec?.runId !== runId || result.state.spec?.ownerId !== ownerId) throw new Error('INVALID_RUN_STATE');
        const sealed = await sealWith(runAad(runId, revision), result);
        return transaction<boolean>(['runs'], 'readwrite', (tx, done) => {
          const runs = tx.objectStore('runs'), current = runs.get(rowKey(runId));
          current.onsuccess = () => {
            if ((current.result?.revision ?? 0) !== expected) { done(false); return; }
            runs.put({ revision, sealed }, rowKey(runId)); done(true);
          };
        });
      },
      async loadRun(runId) {
        if (!IDENTITY.test(runId)) throw new TypeError('INVALID_RUN_STATE');
        const row = await read<Dict | undefined>('runs', rowKey(runId));
        if (!row) return null;
        const result = await unsealWith(runAad(runId, row.revision), row.sealed);
        if (result?.state?.revision !== row.revision || result.state.spec?.runId !== runId || result.state.spec?.ownerId !== ownerId) throw new Error('INVALID_RUN_STATE');
        return result;
      },
      async cancel(id, atMs, requester) {
        if (requester !== undefined && !/^[0-9a-f]{64}$/.test(requester)) throw new TypeError('INVALID_CANCELLATION');
        const key = requester ? scopedKey(id, requester) : rowKey(id);
        const outcome = await transaction<'cancelled' | 'not_claimant'>(['claims', 'cancellations'], 'readwrite', (tx, done) => {
          const claim = tx.objectStore('claims').get(rowKey(id)), store = tx.objectStore('cancellations'), current = store.get(key);
          current.onsuccess = () => {
            // Only the requester holding the claim may cancel it. A tombstone
            // without a requester is the companion's own (it stops any claim).
            if (requester && claim.result?.requester && claim.result.requester !== requester) { done('not_claimant'); return; }
            if (current.result === undefined) store.add({ atMs }, key);
            done('cancelled');
          };
        });
        if (outcome === 'cancelled') channel?.postMessage({ effectId: id });
        return outcome;
      },
      async cancelled(id, requester) {
        return await transaction<boolean>(['cancellations'], 'readonly', (tx, done) => {
          const store = tx.objectStore('cancellations'), all = store.get(rowKey(id)), own = requester ? store.get(scopedKey(id, requester)) : null;
          (own ?? all).onsuccess = () => done(all.result !== undefined || own?.result !== undefined);
        });
      },
      onCancel(listener) { if (!closed) listeners.add(listener); return () => { listeners.delete(listener); }; },
      onClose(listener) { if (!closed) closeListeners.add(listener); return () => { closeListeners.delete(listener); }; },
      release,
      close,
    };
  } catch (error) { channel?.close(); listeners.clear(); db.close(); throw error; } // #109: no channel outlives a failed open
}

// ------------------------------------------------------- session and executor

export interface CompanionEnvironment {
  top?: unknown; self?: unknown; isSecureContext?: boolean; location?: { origin?: string };
  navigator?: { userAgentData?: { brands?: { brand: string; version: string }[] }; userActivation?: { isActive?: boolean; hasBeenActive?: boolean } };
  LanguageModel?: { availability?: (options: Dict) => Promise<string> };
}
export interface SessionReport {
  transportId: string; surface: string; sdkVersion: string; origin: string | null;
  topLevel: boolean; secureContext: boolean; chromeMajor: number | null; officialSdk: boolean;
  localApi: boolean; availability: Record<string, string> | null;
  /** Chrome's own user activation for this document, or null without the API. */
  userActivation: { isActive: boolean; hasBeenActive: boolean } | null;
  executable: boolean; blockers: string[];
}
/** The user activation Chrome reports for this document right now. */
function activationOf(env: CompanionEnvironment): { isActive: boolean; hasBeenActive: boolean } | null {
  const activation = env.navigator?.userActivation;
  return activation ? { isActive: activation.isActive === true, hasBeenActive: activation.hasBeenActive === true } : null;
}
/** This document's session and Chrome local availability (no generation, no
 * session creation, no download: availability() only). */
export async function describeSession({ sdkVersion, firebaseAi, environment = globalThis as CompanionEnvironment, locales = ['ko', 'en'] }: {
  sdkVersion: string; firebaseAi: Dict; environment?: CompanionEnvironment; locales?: string[];
}): Promise<SessionReport> {
  const env = environment;
  const topLevel = env.top !== undefined && env.top === env.self;
  const secureContext = env.isSecureContext === true;
  const brand = env.navigator?.userAgentData?.brands?.find(b => b.brand === 'Google Chrome');
  const chromeMajor = brand && /^\d+$/.test(brand.version) ? Number(brand.version) : null;
  const officialSdk = sdkVersion === SDK_VERSION && isRecord(firebaseAi?.InferenceMode) && typeof firebaseAi?.getGenerativeModel === 'function';
  const provider = env.LanguageModel;
  const localApi = typeof provider === 'function' || (isRecord(provider) && typeof provider.availability === 'function');
  let availability: Record<string, string> | null = null;
  if (localApi && typeof provider?.availability === 'function') {
    availability = {};
    for (const locale of locales) {
      const languages = [locale];
      try { availability[locale] = String(await provider.availability({ expectedInputs: [{ type: 'text', languages }], expectedOutputs: [{ type: 'text', languages }] })); }
      catch { availability[locale] = 'error'; }
    }
  }
  const blockers = [
    ...(topLevel ? [] : ['not_top_level_document']), ...(secureContext ? [] : ['insecure_context']),
    ...(chromeMajor !== null && chromeMajor >= MINIMUM_CHROME_MAJOR ? [] : ['unsupported_browser']),
    ...(officialSdk ? [] : ['sdk_version']),
  ];
  return { transportId: TRANSPORT_ID, surface: SURFACE, sdkVersion, origin: env.location?.origin ?? null, topLevel, secureContext,
    chromeMajor, officialSdk, localApi, availability, userActivation: activationOf(env), executable: blockers.length === 0, blockers };
}
type PortExecute = (effect: BoundEffect, options: { signal?: AbortSignal }) => Promise<CoreEvent>;
export interface PortHooks {
  localGuard?: (request: Dict) => Promise<boolean>; measureLocalInput?: (request: Dict, options: Dict) => Promise<Dict>;
  measureLocalOutput?: (request: Dict, rawOutput: string, options: Dict) => Promise<Dict>;
  resolveMedia?: (handle: Dict, request: Dict) => Promise<Dict>; observeResponse?: (effect: BoundEffect, response: Dict) => Promise<Dict>;
  onDispatch?: (effect: BoundEffect) => Promise<void>;
}
export interface CompanionSession {
  readonly report: SessionReport;
  /** Executes one claimed bound effect, or returns its recorded envelope. */
  execute(message: ExecuteMessage, sender: Sender): Promise<ExecuteResult>;
  /** Cancels an effect: no later dispatch, an in-flight call is aborted and
   * its return is recorded as late evidence but never returned. */
  cancel(message: CancelMessage, sender: Sender): Promise<CancelResult>;
  /** Detaches this session from its store (cancel notice and close
   * listeners). Calls still in flight keep running to their outcome. */
  dispose(): void;
}
export type CancelResult = { status: 'cancelled'; inFlight: boolean } | { status: 'rejected' | 'failed'; reason: string };
/** The requester identity a claim and a tombstone are bound to. */
export const requesterKey = (sender: Sender, capability?: Capability): Promise<string> => sha256Hex(canonicalJson({
  origin: sender.origin, context: sender.context,
  ...(capability?.version === 2 ? {
    requesterId: capability.requesterId, requesterSessionId: capability.requesterSessionId,
    companionSessionId: capability.companionSessionId, workspaceId: capability.workspaceId,
  } : {}),
}));
const unknownEvent = (effect: BoundEffect): CoreEvent => effect.kind === 'measure_input'
  ? { type: 'input_measurement_failed', effectId: effect.id, error: 'unknown' }
  : { type: 'sdk_failed', effectId: effect.id, error: 'unknown', noDispatchVerified: false };

export type ServerDispatchDecision = { dispatch: false } | { dispatch: true; observedAtMs: number; nonce: string };

export async function createCompanionSession({
  ownerId, firebaseAi, createAi, sdkVersion, verifier, store, clock = Date.now, environment, port = {},
  authorizeServerDispatch, monotonicClock = () => performance.now(),
}: {
  ownerId: string; firebaseAi: Dict; createAi: (request: Dict) => unknown; sdkVersion: string; verifier: CapabilityVerifier;
  store: CompanionStore; clock?: () => number; environment?: CompanionEnvironment; port?: PortHooks;
  authorizeServerDispatch?: (input: { capability: ServerCapability; effect: BoundEffect }) => Promise<ServerDispatchDecision>;
  monotonicClock?: () => number;
}): Promise<CompanionSession> {
  if (!IDENTITY.test(ownerId) || typeof verifier?.verify !== 'function' || typeof store?.admit !== 'function') throw new TypeError('INVALID_COMPANION_SESSION');
  const env = environment ?? globalThis as CompanionEnvironment;
  const report = await describeSession({ sdkVersion, firebaseAi, environment: env });
  const createPort = firebasePort.createFirebaseSdkPort as unknown as (options: Dict) => PortExecute;
  const measureLocal = (port.measureLocalInput ?? firebasePort.measureChromeInput) as NonNullable<PortHooks['measureLocalInput']>;
  type Entry = { controller: AbortController; cancelled: boolean; requester: string };
  const inFlight = new Map<string, Entry>();
  // A cancel notice from another document is not authenticated (any script
  // of this origin can post one): abort only once the durable tombstone is
  // read back. An unreadable store aborts nothing here; the gate below
  // re-reads it before every dispatch (#109).
  const unsubscribe = [
    store.onCancel(id => {
      const entry = inFlight.get(id);
      if (!entry) return;
      store.cancelled(id, entry.requester).then(cancelled => { if (cancelled && inFlight.get(id) === entry) { entry.cancelled = true; entry.controller.abort(); } }, () => {});
    }),
    // A closed store (close() or a versionchange) can keep no result: stop
    // the SDK calls in flight instead of letting them run on (#109).
    store.onClose(() => { for (const entry of inFlight.values()) entry.controller.abort(); }),
  ];
  /** The port for one claimed effect: every SDK dispatch (local measurement,
   * cloud countTokens, generateContent) first re-reads the durable
   * cancellation tombstone, which another document may have written. */
  function portFor(effect: BoundEffect, capability: Capability, entry: Entry): PortExecute {
    const gate = async () => {
      let cancelled: boolean;
      try { cancelled = entry.cancelled || await store.cancelled(effect.id, entry.requester); }
      // Fail closed without calling it a cancellation: no dispatch, and the
      // port records its own non-deadline failure (#109).
      catch { throw new Error('CANCEL_STATE_UNREADABLE'); }
      if (cancelled) { entry.cancelled = true; entry.controller.abort(); throw new Error('CANCELLED_BEFORE_DISPATCH'); }
    };
    const permitGate = async () => {
      await gate();
      if (capability.version !== 2) return;
      if (!authorizeServerDispatch) throw new Error('CAPABILITY_DISPATCH_DENIED');
      const startedAt = monotonicClock();
      if (!Number.isFinite(startedAt) || startedAt < 0) throw new Error('CAPABILITY_CLOCK_UNAVAILABLE');
      const decision = await authorizeServerDispatch({
        capability: structuredClone(capability), effect: structuredClone(effect),
      });
      const receivedAt = monotonicClock();
      if (decision?.dispatch !== true || decision.nonce !== capability.nonce
        || !Number.isSafeInteger(decision.observedAtMs) || decision.observedAtMs < capability.issuedAtMs) {
        throw new Error('CAPABILITY_DISPATCH_DENIED');
      }
      const observedAtMs = decision.observedAtMs;
      await gate();
      // Count the entire round trip as time elapsed since the server observation.
      const checkedAt = monotonicClock();
      const elapsedMs = checkedAt - startedAt;
      if (!Number.isFinite(receivedAt) || !Number.isFinite(checkedAt) || receivedAt < startedAt || checkedAt < receivedAt
        || elapsedMs > MAX_AUTHORITY_ROUND_TRIP_MS
        || observedAtMs + Math.ceil(elapsedMs) >= Math.min(capability.expiresAtMs, effect.request.deadlineMs)) {
        throw new Error('CAPABILITY_DISPATCH_EXPIRED');
      }
    };
    const guarded = (model: Dict) => new Proxy(model, {
      get(target, name) {
        if (name === 'countTokens') return async (...args: unknown[]) => { await permitGate(); return target.countTokens(...args); };
        const value = Reflect.get(target, name, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return createPort({
      firebaseAi: { ...firebaseAi, getGenerativeModel: (ai: unknown, params: Dict) => guarded(firebaseAi.getGenerativeModel(ai, params)) },
      createAi, sdkVersion, clock, ...port,
      measureLocalInput: async (request: Dict, options: Dict) => { await gate(); return measureLocal(request, options); },
      // After the host's own hook and immediately before generateContent:
      // a tombstone here is a verified non-dispatch.
      onDispatch: async (dispatched: BoundEffect) => { await port.onDispatch?.(dispatched); await permitGate(); },
    });
  }
  /** Contract: Chrome user activation is received in Chrome itself. Host
   * booleans from the requester do not stand in for it. */
  const activated = () => { const activation = activationOf(env); return !!activation && (activation.isActive || activation.hasBeenActive); };
  const reject = (reason: string): ExecuteResult => ({ status: 'rejected', reason });
  async function receiptFor(effect: BoundEffect, capability: Capability, event: CoreEvent): Promise<OutcomeRecord> {
    const eventJson = JSON.stringify(event);
    try {
      const receipt = await firebasePort.inferenceReceipt(effect, JSON.parse(eventJson), { ownerId, requestedMode: capability.requestedMode });
      return { eventJson, receipt, receiptError: null };
    } catch (error) {
      return { eventJson, receipt: null, receiptError: typeof (error as Dict)?.code === 'string' ? (error as Dict).code : 'receipt_failed' };
    }
  }
  const envelopeOf = (status: 'executed' | 'recorded' | 'withheld', record: OutcomeRecord): ExecuteResult => ({
    status, envelope: JSON.parse(record.eventJson), receipt: record.receipt, ...(record.receiptError ? { receiptError: record.receiptError } : {}),
  });
  async function run(effect: BoundEffect, capability: Capability, binding: string, entry: Entry): Promise<ExecuteResult> {
    let admission = await store.admit(effect.id, binding, capability.nonce, undefined, entry.requester);
    // Contention is transient (another document's interrupted-claim check
    // holds the lock without a claim): try once more, then report it apart
    // from a claim owned elsewhere.
    if (admission.state === 'contended') { await new Promise(resolve => setTimeout(resolve, 25)); admission = await store.admit(effect.id, binding, capability.nonce, undefined, entry.requester); }
    switch (admission.state) {
      // Cancellation is checked first in the same transaction as the outcome.
      case 'recorded': return envelopeOf('recorded', admission.outcome);
      // `stale` needs a run guard, which requester effects never pass.
      case 'cancelled': case 'nonce_replayed': case 'binding_mismatch': case 'stale': return reject(admission.state);
      case 'contended': return { status: 'contended', reason: 'claim_lock_contended' };
      case 'live': return { status: 'in_progress', reason: 'claimed_by_live_document' };
      case 'liveness_unknown': return { status: 'pending', reason: 'claim_liveness_unknown' };
      case 'interrupted': {
        // Never re-run an interrupted claim: it is UNKNOWN, recorded once.
        const record = await receiptFor(effect, capability, unknownEvent(effect));
        const recorded = await store.closeInterrupted(effect.id, binding, record);
        if (recorded) return envelopeOf('recorded', record);
        const existing = await store.outcome(effect.id);
        return existing && !existing.late ? envelopeOf('recorded', existing) : reject('cancelled');
      }
    }
    // Claimed: the claim is durable before any SDK I/O below.
    const event = effect.kind === 'invoke_sdk' && effect.request.mode === 'only_on_device' && !activated()
      // The port's own failure shape for a refused local route.
      ? { type: 'sdk_failed', effectId: effect.id, error: 'unsupported', noDispatchVerified: true }
      : await portFor(effect, capability, entry)(structuredClone(effect), { signal: entry.controller.signal }).catch((): CoreEvent => unknownEvent(effect));
    const record = await receiptFor(effect, capability, event);
    let late: boolean;
    try {
      late = await store.recordOutcome(effect.id, binding, record);
    } catch {
      // A definite write failure (too large, quota, closed): the result is
      // withheld. Record UNKNOWN in its place, then end the claim either way;
      // this document will not return the unrecorded result (issue #106).
      // Whether it was cancelled is read from the tombstone (#109).
      let cancelled: boolean;
      try { cancelled = await store.cancelled(effect.id, entry.requester); } catch { store.release(effect.id); return { status: 'failed', reason: 'outcome_not_durable' }; }
      if (cancelled) { store.release(effect.id); return reject('cancelled'); }
      const substitute = await receiptFor(effect, capability, unknownEvent(effect));
      try { return await store.recordOutcome(effect.id, binding, substitute) ? reject('cancelled') : envelopeOf('withheld', substitute); }
      catch { store.release(effect.id); return { status: 'failed', reason: 'outcome_not_durable' }; }
    }
    // A return after cancellation (here or in any other document) is kept as
    // late evidence, never returned. The stored flag decides, so the answer
    // and a later redelivery always agree (#109).
    return late ? reject('cancelled') : envelopeOf('executed', record);
  }
  return {
    report,
    async execute(message, sender) {
      if (!report.executable) return reject('host_unsupported');
      if (!exactKeys(message, ['capability', 'effect'])) return reject('message_shape');
      message = structuredClone(message);
      sender = structuredClone(sender);
      const reason = await verifier.verify(message, sender, clock());
      if (reason) return reject(reason);
      const { effect, capability } = message;
      if (capability.version === 2) {
        if (ownerId !== capability.ownerId || report.origin !== capability.companionOrigin) return reject('binding_mismatch');
        if (typeof authorizeServerDispatch !== 'function') return reject('authority_required');
      }
      if (inFlight.has(effect.id)) return { status: 'in_progress', reason: 'claimed_by_this_document' };
      // The claim belongs to the requester that made it: a redelivery from
      // another requester is a binding mismatch, never its envelope (C2).
      const requester = await requesterKey(sender, capability);
      const binding = await sha256Hex(canonicalJson({
        ownerId, requestedMode: capability.requestedMode,
        requester: capability.version === 2 ? requester : { origin: sender.origin, context: sender.context },
        effect,
      }));
      const entry = { controller: new AbortController(), cancelled: false, requester };
      if (inFlight.has(effect.id)) return { status: 'in_progress', reason: 'claimed_by_this_document' };
      inFlight.set(effect.id, entry);
      try { return await run(effect, capability, binding, entry); }
      catch { return { status: 'failed', reason: 'store_unavailable' }; }
      finally { inFlight.delete(effect.id); }
    },
    async cancel(message, sender) {
      if (!exactKeys(message, ['capability', 'effectId'])) return { status: 'rejected', reason: 'message_shape' };
      message = structuredClone(message);
      sender = structuredClone(sender);
      const reason = await verifier.verifyCancel(message, sender, clock());
      if (reason) return { status: 'rejected', reason };
      if (message.capability.version === 2 && (ownerId !== message.capability.ownerId || report.origin !== message.capability.companionOrigin)) {
        return { status: 'rejected', reason: 'binding_mismatch' };
      }
      // The tombstone is the requester's; another requester's claim refuses
      // it. Only once it is durable is a call of that requester aborted.
      const requester = await requesterKey(sender, message.capability);
      let outcome: 'cancelled' | 'not_claimant';
      try { outcome = await store.cancel(message.effectId, clock(), requester); }
      catch { return { status: 'failed', reason: 'cancel_not_durable' }; }
      if (outcome === 'not_claimant') return { status: 'rejected', reason: 'not_claimant' };
      const entry = inFlight.get(message.effectId);
      const own = !!entry && entry.requester === requester;
      if (own) { entry.cancelled = true; entry.controller.abort(); }
      return { status: 'cancelled', inFlight: own };
    },
    dispose() { for (const off of unsubscribe.splice(0)) off(); },
  };
}
