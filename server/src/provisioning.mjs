import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { workspacePaths } from './authority.mjs';

const lifetimeMs = 120_000;
const retentionMs = 24 * 60 * 60_000;
const ecdsa = { name: 'ECDSA', hash: 'SHA-256' };
const ids = ['workspaceId', 'requesterSessionId', 'companionSessionId'];
const fields = [...ids, 'origin', 'context', 'companionOrigin', 'requesterPublicKey', 'companionPublicKey'];
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = (text) => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(text);
const time = (value) => Number.isSafeInteger(value) && value >= 0;

function requireProvisioning(ok) {
  if (!ok) throw Object.assign(new Error('provisioning_denied'), { code: 'provisioning_denied' });
}

function decode(value, max) {
  requireProvisioning(typeof value === 'string' && value.length > 0 && value.length <= max && !/[^A-Za-z0-9_-]/u.test(value));
  const result = Buffer.from(value, 'base64url');
  requireProvisioning(result.toString('base64url') === value);
  return result;
}

async function publicKey(spki) {
  try {
    return await crypto.subtle.importKey(
      'spki', decode(spki, 160), { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'],
    );
  } catch { requireProvisioning(false); }
}

function httpsOrigin(value) {
  if (typeof value !== 'string' || value.length > 512) return false;
  try { const url = new URL(value); return url.protocol === 'https:' && url.origin === value; }
  catch { return false; }
}

function requesterOrigin(origin, context) {
  return context === 'chrome_extension' ? typeof origin === 'string' && origin.length === 51
      && /^chrome-extension:\/\/[a-p]{32}$/u.test(origin)
    : context === 'windows_runtime' && httpsOrigin(origin);
}

export function registrationProofBytes(intent, role) {
  return new TextEncoder().encode(JSON.stringify([
    'memoed-provisioning@1', role, intent.intentId, intent.fingerprint, intent.challenge, intent.expiresAtMs,
  ]));
}

// Enrolled device lanes: session records, single-use evidence and the app ID shape.
export const enrollmentLanes = new Map([
  ['android_requester', { sessions: 'androidDeviceSessions', evidence: 'androidEnrollmentEvidence',
    appId: /^1:[0-9]+:android:[a-fA-F0-9]+$/u }],
  ['ios_requester', { sessions: 'iosDeviceSessions', evidence: 'iosEnrollmentEvidence', appId: /^1:[0-9]+:ios:[0-9a-f]+$/u }],
  ['web_requester', { sessions: 'webDeviceSessions', evidence: 'webEnrollmentEvidence', appId: /^1:[0-9]+:web:[0-9a-f]+$/u }],
]);

function deviceQuotaExceeded() {
  return Object.assign(new Error('device_quota_exceeded'), { code: 'device_quota_exceeded' });
}

// One document per account and lane lists the sessions that count against maxSessionsPerOwner.
export function deviceQuotaPath(ownerId, role) {
  return 'deviceEnrollmentOwners/' + hash([ownerId, role]);
}

// Sessions still counted: not revoked by an operator (removed from the list) and not expired.
export function activeQuotaSessions(quota, now) {
  const sessions = Array.isArray(quota?.sessions) ? quota.sessions : [];
  return sessions.filter((entry) => entry && (entry.expiresAtMs === null || entry.expiresAtMs > now));
}

export function createAndroidDeviceEnrollment({ store, verifyEnrollment, clock = Date.now }) {
  return createDeviceEnrollment({ store, verifyEnrollment, clock, role: 'android_requester' });
}

// maxSessionsPerOwner (optional) caps the live sessions one account holds in this lane, across
// workspaces; an expired session, or one an operator revoked (device-sessions.mjs), frees its slot.
// Android keys are hardware-attested and uncapped. sessionLifetimeMs (optional) ends a session: its
// session, key and principal records then carry expiresAtMs/deleteAfterMs and the retention sweep
// removes them.
export function createDeviceEnrollment({ store, verifyEnrollment, clock = Date.now, role, maxSessionsPerOwner,
  sessionLifetimeMs }) {
  const lane = enrollmentLanes.get(role);
  requireProvisioning(typeof verifyEnrollment === 'function' && lane
    && (maxSessionsPerOwner === undefined || (Number.isSafeInteger(maxSessionsPerOwner) && maxSessionsPerOwner > 0))
    && (sessionLifetimeMs === undefined || (Number.isSafeInteger(sessionLifetimeMs) && sessionLifetimeMs > 0)));
  return async (authenticated, input) => {
    const { ownerId } = authenticated;
    const selection = structuredClone(input);
    const fields = ['workspaceId', 'sessionId', 'firebaseAppId', 'publicKey', 'enrollmentProof'];
    requireProvisioning(selection && typeof selection === 'object' && !Array.isArray(selection)
      && Object.keys(selection).length === fields.length
      && fields.every((field) => Object.hasOwn(selection, field)) && id(selection.workspaceId) && id(selection.sessionId)
      && typeof selection.firebaseAppId === 'string' && selection.firebaseAppId.length <= 128
      && lane.appId.test(selection.firebaseAppId)
      && typeof selection.enrollmentProof === 'string' && selection.enrollmentProof.length > 0
      && selection.enrollmentProof.length <= 24_576);
    const { workspaceId, sessionId, firebaseAppId, publicKey: spki } = selection;
    const key = await publicKey(spki);
    const canonicalSpki = Buffer.from(await crypto.subtle.exportKey('spki', key)).toString('base64url');
    requireProvisioning(spki === canonicalSpki);
    const paths = workspacePaths(ownerId, workspaceId);
    const approval = await verifyEnrollment({ ownerId, ...selection });
    requireProvisioning(approval && id(approval.evidenceId) && time(approval.expiresAtMs));

    const requesterId = 'device-' + randomUUID();
    const sessionPath = paths(lane.sessions, sessionId);
    const keyPath = paths('deviceKeys', spki);
    const evidencePath = paths(lane.evidence, approval.evidenceId);
    const principalPath = paths('requesterPrincipals', requesterId);
    const quotaPath = deviceQuotaPath(ownerId, role);
    return store.runTransaction(async (tx) => {
      const prior = await Promise.all([sessionPath, keyPath, evidencePath, principalPath].map((path) => tx.get(path)));
      const quota = maxSessionsPerOwner === undefined ? null : await tx.get(quotaPath);
      const now = clock();
      requireProvisioning(prior.every((record) => !record) && time(now)
        && now < approval.expiresAtMs && approval.expiresAtMs - now <= lifetimeMs);
      const expiresAtMs = sessionLifetimeMs === undefined ? null : now + sessionLifetimeMs;
      const expiry = expiresAtMs === null ? {} : { expiresAtMs, deleteAfterMs: expiresAtMs };
      if (maxSessionsPerOwner !== undefined) {
        const active = activeQuotaSessions(quota, now);
        if (active.length >= maxSessionsPerOwner) throw deviceQuotaExceeded();
        const sessions = [...active, { workspaceId, sessionId, expiresAtMs }];
        // The list document expires with its last expiring session; one with a lifetime-less session stays.
        const last = sessions.every((entry) => entry.expiresAtMs !== null)
          ? Math.max(...sessions.map((entry) => entry.expiresAtMs)) : null;
        tx.set(quotaPath, { sessions, ...(last === null ? {} : { deleteAfterMs: last }) });
      }
      const generation = 1;
      // A production verifier also returns what the hardware attested (security level, package)
      // or the enrollment stage; the question verifier requires it before granting a scope.
      tx.set(sessionPath, { publicKey: spki, firebaseAppId, requesterId, generation, revoked: false,
        ...(approval.attestation ? { attestation: structuredClone(approval.attestation) } : {}),
        ...(role === 'android_requester' ? {} : { enrolledAtMs: now }), ...expiry });
      tx.set(keyPath, { role, sessionId, ...expiry });
      tx.set(evidencePath, { deleteAfterMs: approval.expiresAtMs });
      tx.set(principalPath, { requesterSessionId: sessionId, ...expiry });
      return { workspaceId, sessionId, firebaseAppId, requesterId, generation };
    });
  };
}

export function createProvisioning({ store, verifyConfirmation, clock = Date.now }) {
  requireProvisioning(typeof verifyConfirmation === 'function');
  return {
    async begin(authenticated, input) {
      const { ownerId } = authenticated;
      const selection = structuredClone(input);
      requireProvisioning(selection && Object.keys(selection).length === fields.length
        && fields.every((name) => Object.hasOwn(selection, name)) && ids.every((name) => id(selection[name]))
        && requesterOrigin(selection.origin, selection.context) && httpsOrigin(selection.companionOrigin)
        && selection.requesterPublicKey !== selection.companionPublicKey);
      const spki = [selection.requesterPublicKey, selection.companionPublicKey];
      const keys = await Promise.all(spki.map(publicKey));
      const canonical = await Promise.all(keys.map(async (key) =>
        Buffer.from(await crypto.subtle.exportKey('spki', key)).toString('base64url')));
      requireProvisioning(spki.every((entry, index) => entry === canonical[index]));
      const makeKey = workspacePaths(ownerId, selection.workspaceId);
      const intentId = randomUUID();
      const requesterId = 'device-' + randomUUID();
      const challenge = randomBytes(32).toString('base64url');
      const fingerprint = hash([ownerId, requesterId, ...fields.map((name) => selection[name])]);
      const path = makeKey('provisioning', intentId);
      return store.runTransaction(async (tx) => {
        if (await tx.get(path)) requireProvisioning(false);
        const now = clock();
        requireProvisioning(time(now));
        const expiresAtMs = now + lifetimeMs;
        tx.set(path, {
          fingerprint, selection: { ...selection, requesterId }, challengeHash: hash(challenge), createdAtMs: now, expiresAtMs,
          confirmedAtMs: null, deleteAfterMs: now + retentionMs,
        });
        return { intentId, challenge, fingerprint, expiresAtMs };
      });
    },
    async confirm(authenticated, input) {
      const { ownerId } = authenticated;
      requireProvisioning(input && typeof input === 'object' && !Array.isArray(input));
      const { workspaceId, intentId, challenge, requesterSignature, companionSignature, confirmation } = structuredClone(input);
      const makeKey = workspacePaths(ownerId, workspaceId);
      requireProvisioning(id(intentId) && decode(challenge, 43).length === 32);
      const intentPath = makeKey('provisioning', intentId);
      const record = await store.runTransaction((tx) => tx.get(intentPath));
      requireProvisioning(record && record.confirmedAtMs === null && record.challengeHash === hash(challenge));
      const { selection, fingerprint, expiresAtMs } = record;
      const intent = { intentId, fingerprint, challenge, expiresAtMs };
      const [requesterKey, companionKey] = await Promise.all([
        publicKey(selection.requesterPublicKey), publicKey(selection.companionPublicKey),
      ]);
      const [requesterOwnsKey, companionOwnsKey] = await Promise.all([
        crypto.subtle.verify(ecdsa, requesterKey, decode(requesterSignature, 86), registrationProofBytes(intent, 'requester')),
        crypto.subtle.verify(ecdsa, companionKey, decode(companionSignature, 86), registrationProofBytes(intent, 'companion')),
      ]);
      requireProvisioning(requesterOwnsKey && companionOwnsKey
        && await verifyConfirmation({ ownerId, workspaceId, intentId, fingerprint, confirmation }) === true);

      const { requesterId, requesterSessionId, companionSessionId } = selection;
      const pairPath = makeKey('relayPairs', requesterSessionId);
      const companionPath = makeKey('companionSessions', companionSessionId);
      const principalPath = makeKey('requesterPrincipals', requesterId);
      const publicKeyPaths = [selection.requesterPublicKey, selection.companionPublicKey]
        .map((spki) => makeKey('deviceKeys', spki));
      return store.runTransaction(async (tx) => {
        const current = await tx.get(intentPath);
        const pair = await tx.get(pairPath);
        const companion = await tx.get(companionPath);
        const principal = await tx.get(principalPath);
        const usedKeys = await Promise.all(publicKeyPaths.map((path) => tx.get(path)));
        const now = clock();
        requireProvisioning(current?.confirmedAtMs === null && current.fingerprint === fingerprint
          && current.challengeHash === record.challengeHash && current.expiresAtMs === expiresAtMs && time(now)
          && current.createdAtMs <= now && now < expiresAtMs && !pair && !companion && !principal && usedKeys.every((entry) => !entry));
        tx.set(pairPath, { ...selection, ownerId, generation: 1, companionGeneration: 1 });
        tx.set(principalPath, { requesterSessionId });
        tx.set(publicKeyPaths[0], { role: 'requester', sessionId: requesterSessionId });
        tx.set(publicKeyPaths[1], { role: 'companion', sessionId: companionSessionId });
        tx.set(companionPath, { companionSessionId, requesterSessionId, publicKey: selection.companionPublicKey, generation: 1 });
        tx.set(intentPath, { ...current, confirmedAtMs: now });
        return { requesterId, requesterSessionId, companionSessionId, generation: 1 };
      });
    },
  };
}
