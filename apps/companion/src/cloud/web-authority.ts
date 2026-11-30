/** Web question authority client (docs/execution/v5.5/web-question-authority-contract.md).
 * The browser twin of the Android transport: a non-extractable WebCrypto P-256
 * device key, a single-use server challenge per request, the shared
 * `memoed-pair-proof@1` proof, the web enrollment proof and the signed device
 * receipt. It carries no Firebase secret; ID and App Check tokens come from the
 * caller for each request and are never stored here. */

export const CONTROL_PATH = '/v0/authority';
export const VERIFICATION_PATH = '/v0/web-question-verification';
export const ROLE = 'web_requester';
export const PROOF_VERSION = 'memoed-pair-proof@1';
export const ENROLLMENT_VERSION = 'memoed-web-enrollment@1';
export const RECEIPT_VERSION = 'memoed-web-question-receipt@2';
export const PROOF_FIELDS = ['ownerId', 'workspaceId', 'role', 'sessionId', 'generation', 'keyId',
  'nonce', 'bodySha256', 'issuedAtMs', 'expiresAtMs', 'explicitRequest'] as const;
export const RECEIPT_FIELDS = ['ownerId', 'workspaceId', 'requesterSessionId', 'generation', 'runId', 'scopeDigest',
  'effectId', 'effectSha256', 'kind', 'inputSha256', 'outcome', 'observedAtMs', 'inferenceSource'] as const;
const EXPLICIT = new Set(['register_scope', 'acquire_lease', 'question_scope_ready']);
const CONTROL = new Set(['register_scope', 'acquire_lease', 'snapshot', 'completed_question_snapshot',
  'claim_measurement', 'reserve', 'claim_dispatch', 'release', 'settle_question']);
const VERIFY = new Set(['question_scope_ready', 'question_verify_measurement', 'question_verify_invocation']);
const OWNER_ONLY = new Set(['begin_web_enrollment', 'register_web_device', 'issue_device_challenge']);
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const MAX_SERVER_AHEAD_MS = 5_000;
const MAX_BODY = 65_536;
const encoder = new TextEncoder();

type Dict = Record<string, any>;
export interface Credentials { idToken: string; appCheck: string }
/** Sends one POST and returns the response JSON text (`{result}` or `{error}`). */
export type Send = (path: string, body: string, credentials: Credentials, proof: string | null) => Promise<string>;
export interface DeviceKey {
  /** P-256 SPKI, canonical base64url. */
  publicKey: string;
  /** ECDSA P-256 / SHA-256 raw r‖s (64 bytes). */
  sign(bytes: Uint8Array): Promise<Uint8Array>;
}

export class AuthorityError extends Error {
  code: string;
  constructor(code: string) { super(code); this.code = code; }
}
const fail = (code: string): never => { throw new AuthorityError(code); };

export function base64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromBase64url(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4);
  return Uint8Array.from(atob(padded), char => char.charCodeAt(0));
}
export async function sha256Hex(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? encoder.encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}
/** The server's keyId: SHA-256 of the JSON string of the SPKI (device-proof.mjs `hash`). */
export const keyIdOf = (publicKey: string) => sha256Hex(JSON.stringify(publicKey));

/** A device key whose private half never leaves WebCrypto. */
export async function createDeviceKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as Promise<CryptoKeyPair>;
}
export async function deviceKey(pair: CryptoKeyPair): Promise<DeviceKey> {
  if (pair.privateKey.extractable) throw new TypeError('DEVICE_KEY_EXTRACTABLE');
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  return {
    publicKey: base64url(spki),
    async sign(bytes) {
      return new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, bytes as BufferSource));
    },
  };
}

/** Exact signed bytes: JSON array of the version and the fields in order. */
export const signedBytes = (version: string, fields: readonly string[], values: Dict) =>
  encoder.encode(JSON.stringify([version, ...fields.map(field => values[field])]));

async function signedEnvelope(key: DeviceKey, version: string, fields: readonly string[], values: Dict): Promise<string> {
  const signature = await key.sign(signedBytes(version, fields, values));
  if (signature.length !== 64) fail('INVALID_SIGNATURE_LENGTH');
  const envelope: Dict = {};
  for (const field of fields) envelope[field] = values[field];
  envelope.signature = base64url(signature);
  return base64url(encoder.encode(JSON.stringify(envelope)));
}

export interface ReceiptValues {
  ownerId: string; workspaceId: string; requesterSessionId: string; generation: number; runId: string;
  scopeDigest: string; effectId: string; effectSha256: string; kind: 'measure_input' | 'invoke_sdk';
  inputSha256: string; outcome: 'input_measured' | 'sdk_returned'; observedAtMs: number;
  inferenceSource: 'on_device' | 'in_cloud' | null;
}
/** `memoed-web-question-receipt@2`: source is the SDK outcome claim, not an independent server observation. */
export const signDeviceReceipt = (key: DeviceKey, values: ReceiptValues) =>
  signedEnvelope(key, RECEIPT_VERSION, RECEIPT_FIELDS, values);

const ENROLLMENT_FIELDS = ['ownerId', 'workspaceId', 'sessionId', 'firebaseAppId', 'publicKey', 'nonce', 'issuedAtMs', 'expiresAtMs'] as const;

function parseEnvelope(text: string): Dict {
  if (typeof text !== 'string' || encoder.encode(text).length > MAX_BODY) fail('INVALID_RESPONSE');
  let envelope: Dict;
  try { envelope = JSON.parse(text); } catch { return fail('INVALID_RESPONSE'); }
  if (envelope && typeof envelope.error === 'string') fail(envelope.error);
  if (!envelope || typeof envelope.result !== 'object' || envelope.result === null) fail('INVALID_RESPONSE');
  return envelope.result;
}

export interface WebAuthorityOptions {
  ownerId: string; workspaceId: string; sessionId: string; key: DeviceKey;
  /** Fresh tokens for each request; never cached here. */
  credentials: () => Promise<Credentials>;
  /** Throws when registration or consent no longer hold. `operation` is the one about to be sent. */
  requireCurrent: (operation: string) => void | Promise<void>;
  send: Send;
  /** Bounded receipt cleanup remains available after the Goal has stopped. */
  cleanupSend?: Send;
  clock?: () => number;
  monotonic?: () => number;
}

export function createWebAuthority(options: WebAuthorityOptions) {
  const { ownerId, workspaceId, sessionId, key, send } = options;
  const clock = options.clock ?? Date.now;
  const monotonic = options.monotonic ?? (() => performance.now());
  if (![ownerId, workspaceId, sessionId].every(value => ID.test(value))) throw new TypeError('INVALID_WEB_AUTHORITY_IDENTITY');
  let serverClock: { latestAtReceiptMs: number; receivedAt: number } | null = null;
  const keyId = keyIdOf(key.publicKey);
  // Reuse adjacent reads within Android A3's narrow bounds, never a challenge or admission.
  let mutationGeneration = 0;
  let cachedSnapshot: {body: string; result: Dict; generation: number; receivedAt: number} | null = null;
  const invalidateSnapshot = () => { mutationGeneration++; cachedSnapshot = null; };

  const fresh = (observedAtMs: number, now: number) => observedAtMs >= now - 30_000 && observedAtMs <= now + MAX_SERVER_AHEAD_MS;
  function beforeExpiry(expiresAtMs: number) {
    const latest = serverClock ? serverClock.latestAtReceiptMs + Math.max(0, monotonic() - serverClock.receivedAt) : 0;
    return Math.max(clock(), latest) < expiresAtMs;
  }
  async function current(operation: string) { await options.requireCurrent(operation); }

  async function signedPost(path: string, body: string): Promise<string> {
    const command = JSON.parse(body);
    const operation = command?.operation;
    if (command?.workspaceId !== workspaceId || Object.hasOwn(command, 'ownerId')
      || !(path === CONTROL_PATH ? CONTROL.has(operation) : path === VERIFICATION_PATH && VERIFY.has(operation))) {
      fail('INVALID_AUTHORITY_COMMAND');
    }
    if (encoder.encode(body).length > MAX_BODY) fail('body_too_large');
    const sendRequest = ['release', 'settle_question'].includes(operation) ? options.cleanupSend ?? send : send;
    await current(operation);
    const credentials = await options.credentials();
    await current(operation);
    const started = monotonic();
    const challenge = parseEnvelope(await sendRequest(CONTROL_PATH, JSON.stringify({
      operation: 'issue_device_challenge', workspaceId, sessionId, role: ROLE,
    }), credentials, null));
    const received = monotonic();
    const { issuedAtMs, expiresAtMs, generation, nonce } = challenge;
    if (!Number.isSafeInteger(issuedAtMs) || !Number.isSafeInteger(expiresAtMs) || !Number.isSafeInteger(generation)
      || generation <= 0 || typeof nonce !== 'string' || !NONCE.test(nonce) || challenge.keyId !== await keyId
      || !fresh(issuedAtMs, clock()) || expiresAtMs <= issuedAtMs || expiresAtMs > issuedAtMs + 30_000) {
      fail('INVALID_DEVICE_CHALLENGE');
    }
    // The full round trip bounds server time after receipt.
    serverClock = { latestAtReceiptMs: issuedAtMs + Math.max(0, received - started), receivedAt: received };
    if (!beforeExpiry(expiresAtMs)) fail('expired');
    const proof = await signedEnvelope(key, PROOF_VERSION, PROOF_FIELDS, {
      ownerId, workspaceId, role: ROLE, sessionId, generation, keyId: await keyId, nonce,
      bodySha256: await sha256Hex(body), issuedAtMs, expiresAtMs, explicitRequest: EXPLICIT.has(operation),
    });
    await current(operation);
    if (!beforeExpiry(expiresAtMs)) fail('expired');
    return sendRequest(path, body, credentials, proof);
  }

  async function post(path: string, body: string): Promise<string> {
    const mutation = JSON.parse(body)?.operation !== 'snapshot';
    if (mutation) invalidateSnapshot();
    try { return await signedPost(path, body); }
    finally { if (mutation) invalidateSnapshot(); }
  }

  /** Control operations; scope reads are clamped to this device's clock like Android. */
  async function submit(command: Dict): Promise<Dict> {
    const body = JSON.stringify(command);
    const snapshot = command.operation === 'snapshot';
    if (snapshot && cachedSnapshot?.body === body) {
      await current('snapshot'); // Consent/identity still hold on every read.
      const cached = cachedSnapshot;
      if (cached && cached.generation === mutationGeneration) {
        const age = monotonic() - cached.receivedAt;
        const observedAge = clock() - cached.result.observedAtMs;
        if (age >= 0 && age < 5_000 && observedAge >= 0 && observedAge <= 25_000) return structuredClone(cached.result);
      }
    }
    const generation = mutationGeneration;
    const result = parseEnvelope(await post(CONTROL_PATH, body));
    if (['register_scope', 'snapshot', 'completed_question_snapshot'].includes(command.operation)) {
      const now = clock();
      if (!Number.isSafeInteger(result.observedAtMs) || !fresh(result.observedAtMs, now)) fail('QUESTION_SCOPE_DENIED');
      if (result.observedAtMs > now) result.observedAtMs = now;
    }
    if (snapshot && generation === mutationGeneration && clock() - result.observedAtMs <= 25_000) {
      cachedSnapshot = {body, result: structuredClone(result), generation, receivedAt: monotonic()};
    }
    return result;
  }

  async function verify(command: Dict): Promise<Dict> {
    const result = parseEnvelope(await post(VERIFICATION_PATH, JSON.stringify(command)));
    if (result.verified !== true || result.runId !== command.runId || result.scopeDigest !== command.scopeDigest
      || (result.effectId ?? null) !== (command.effectId ?? null)) fail('QUESTION_NOT_VERIFIED');
    return result;
  }

  return { post, submit, verify, beforeExpiry, keyId };
}
export type WebAuthority = ReturnType<typeof createWebAuthority>;

/** Owner-only enrollment (§4): server nonce, then the key-possession proof. */
export async function enrollWebDevice({ ownerId, workspaceId, sessionId, firebaseAppId, key, credentials, send, clock = Date.now }: {
  ownerId: string; workspaceId: string; sessionId: string; firebaseAppId: string; key: DeviceKey;
  credentials: Credentials; send: Send; clock?: () => number;
}) {
  if (![ownerId, workspaceId, sessionId].every(value => ID.test(value)) || !/^1:[0-9]+:web:[0-9a-f]+$/.test(firebaseAppId)) {
    throw new TypeError('INVALID_WEB_ENROLLMENT');
  }
  const begun = parseEnvelope(await send(CONTROL_PATH, JSON.stringify({ operation: 'begin_web_enrollment', workspaceId, sessionId }), credentials, null));
  const { nonce, issuedAtMs, expiresAtMs } = begun;
  const now = clock();
  if (typeof nonce !== 'string' || !NONCE.test(nonce) || !Number.isSafeInteger(issuedAtMs) || !Number.isSafeInteger(expiresAtMs)
    || expiresAtMs <= issuedAtMs || expiresAtMs > issuedAtMs + 30_000 || issuedAtMs > now + MAX_SERVER_AHEAD_MS || now >= expiresAtMs) {
    fail('INVALID_ENROLLMENT_NONCE');
  }
  const enrollmentProof = await signedEnvelope(key, ENROLLMENT_VERSION, ENROLLMENT_FIELDS,
    { ownerId, workspaceId, sessionId, firebaseAppId, publicKey: key.publicKey, nonce, issuedAtMs, expiresAtMs });
  const registered = parseEnvelope(await send(CONTROL_PATH, JSON.stringify({ operation: 'register_web_device', selection: {
    workspaceId, sessionId, firebaseAppId, publicKey: key.publicKey, enrollmentProof,
  } }), credentials, null));
  if (registered.workspaceId !== workspaceId || registered.sessionId !== sessionId || registered.firebaseAppId !== firebaseAppId
    || typeof registered.requesterId !== 'string' || !ID.test(registered.requesterId) || registered.generation !== 1) {
    fail('INVALID_ENROLLMENT_RESULT');
  }
  return { workspaceId, sessionId, firebaseAppId, requesterId: registered.requesterId as string, generation: 1 };
}

type AuthorityGoal = { deadline: number; signal: AbortSignal };

function remainingGoalTime(goal: AuthorityGoal): number {
  goal.signal.throwIfAborted();
  const remaining = goal.deadline - Date.now();
  if (remaining <= 0) throw new DOMException('The Goal deadline has passed.', 'TimeoutError');
  return remaining;
}

/** HTTPS sender for the authority origin (§3). A stopped Goal starts no new requests.
 * Already-sent requests retain a bounded 4 s receipt window after Stop/deadline. */
export function httpsSend(origin: string, fetcher: typeof fetch = fetch, goal?: AuthorityGoal, judgeProxy = false): Send {
  const parsed = URL.parse(origin);
  if (parsed?.protocol !== 'https:' || parsed.origin !== origin) throw new TypeError('INVALID_AUTHORITY_ORIGIN');
  return async (path, body, credentials, proof) => {
    if (path !== CONTROL_PATH && path !== VERIFICATION_PATH) throw new TypeError('INVALID_AUTHORITY_PATH');
    const operation = JSON.parse(body)?.operation;
    if (proof === null && !OWNER_ONLY.has(operation)) throw new TypeError('PROOF_REQUIRED');
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + credentials.idToken,
      'x-firebase-appcheck': credentials.appCheck,
    };
    if (proof !== null) headers['x-memoed-requester-proof'] = proof;
    const controller = new AbortController();
    const expire = () => controller.abort(new DOMException('Authority response timed out.', 'TimeoutError'));
    let timer = setTimeout(expire, goal ? remainingGoalTime(goal) + 4_000 : 4_000);
    const stopped = () => {
      clearTimeout(timer);
      timer = setTimeout(expire, Math.min(4_000, Math.max(0, goal!.deadline + 4_000 - Date.now())));
    };
    goal?.signal.addEventListener('abort', stopped, {once:true});
    try {
      const target = judgeProxy ? (path === CONTROL_PATH ? '/api/judge/authority/control' : '/api/judge/authority/verify') : path;
      const response = await fetcher(origin + target, {
        method: 'POST', mode: judgeProxy ? 'same-origin' : 'cors', credentials: judgeProxy ? 'same-origin' : 'omit', redirect: 'error', cache: 'no-store',
        referrerPolicy: 'no-referrer', body, headers, signal: controller.signal,
      });
      if (response.status !== 200 && (response.status < 400 || response.status > 599)) fail('INVALID_RESPONSE');
      const text = await response.text();
      controller.signal.throwIfAborted();
      if (encoder.encode(text).length > MAX_BODY) fail('INVALID_RESPONSE');
      return text;
    } finally {
      clearTimeout(timer);
      goal?.signal.removeEventListener('abort', stopped);
    }
  };
}
