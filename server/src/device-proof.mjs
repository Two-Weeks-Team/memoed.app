import { createHash, randomBytes } from 'node:crypto';
import { deviceQuestionLanes, workspacePaths } from './authority.mjs';

const fields = [
  'ownerId', 'workspaceId', 'role', 'sessionId', 'generation', 'keyId',
  'nonce', 'bodySha256', 'issuedAtMs', 'expiresAtMs', 'explicitRequest',
];
const maxAgeMs = 30_000;
const keepMs = 24 * 60 * 60_000;
const algorithm = { name: 'ECDSA', hash: 'SHA-256' };
const roles = new Set(['requester', 'companion', ...Object.keys(deviceQuestionLanes)]);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const id = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(value);
const digest = (value) => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value);
const time = (value) => Number.isSafeInteger(value) && value >= 0;

function proofScopeDenied() {
  return Object.assign(new Error('invalid_proof_scope'), { code: 'invalid_proof_scope' });
}

function decode(value, max) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || /[^A-Za-z0-9_-]/u.test(value)) return null;
  const result = Buffer.from(value, 'base64url');
  return result.toString('base64url') === value ? result : null;
}

export function proofBytes(values) {
  return new TextEncoder().encode(JSON.stringify(['memoed-pair-proof@1', ...fields.map((field) => values[field])]));
}

// A device session with expiresAtMs (an iOS debug session) ends at that time.
async function loadSession(tx, paths, role, sessionId, now) {
  const lane = deviceQuestionLanes[role];
  if (lane) {
    const device = await tx.get(paths(lane.sessions, sessionId));
    if (device?.revoked !== false || !id(device.requesterId) || !time(device.generation)
      || device.generation === 0 || !decode(device.publicKey, 160)
      || (device.expiresAtMs !== undefined && !(time(now) && now < device.expiresAtMs))) return null;
    return { keySpki: device.publicKey, keyId: hash(device.publicKey), generation: device.generation,
      requesterId: device.requesterId, firebaseAppId: device.firebaseAppId };
  }
  const companion = role === 'companion' ? await tx.get(paths('companionSessions', sessionId)) : null;
  if (role === 'companion' && !companion) return null;
  const pair = await tx.get(paths('relayPairs', companion?.requesterSessionId ?? sessionId));
  if (!pair || pair.revoked) return null;
  if (companion && (pair.companionSessionId !== companion.companionSessionId || pair.companionGeneration !== companion.generation
    || pair.companionPublicKey !== companion.publicKey)) return null;
  const keySpki = companion ? companion.publicKey : pair.requesterPublicKey;
  const generation = companion ? companion.generation : pair.generation;
  return { keySpki, keyId: hash(keySpki), generation, requesterId: pair.requesterId };
}

function current(proof, now) {
  return time(now) && time(proof.issuedAtMs) && time(proof.expiresAtMs) && proof.issuedAtMs <= now && now < proof.expiresAtMs
    && proof.expiresAtMs - proof.issuedAtMs <= maxAgeMs;
}

function sessionMatches(session, proof) {
  return session?.generation === proof.generation && session.keyId === proof.keyId;
}

export function createPairProofStore({ store, clock = Date.now }) {
  return {
    async challenge({ ownerId, workspaceId, sessionId, role }) {
      if (!roles.has(role) || !id(sessionId)) throw proofScopeDenied();
      const paths = workspacePaths(ownerId, workspaceId);
      const nonce = randomBytes(32).toString('base64url');
      const path = paths('deviceNonces', [role, sessionId, nonce]);
      return store.runTransaction(async (tx) => {
        const session = await loadSession(tx, paths, role, sessionId, clock());
        const prior = await tx.get(path);
        if (!session || prior) throw proofScopeDenied();
        const issuedAtMs = clock();
        if (!time(issuedAtMs)) throw new Error('invalid_clock');
        const expiresAtMs = issuedAtMs + maxAgeMs;
        const { keyId, generation } = session;
        tx.set(path, { keyId, generation, issuedAtMs, expiresAtMs, usedAtMs: null, deleteAfterMs: issuedAtMs + keepMs });
        return { nonce, keyId, generation, issuedAtMs, expiresAtMs };
      });
    },
    async verify({ ownerId, bodySha256, proof: raw }) {
      try {
        const bytes = decode(raw, 8_192);
        if (!bytes) return null;
        const { signature, ...proof } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        const signed = decode(signature, 86);
        if (signed?.length !== 64 || Object.keys(proof).length !== fields.length
          || !fields.every((field) => Object.hasOwn(proof, field)) || proof.ownerId !== ownerId
          || !digest(bodySha256) || proof.bodySha256 !== bodySha256 || !id(proof.sessionId) || !roles.has(proof.role)
          || !digest(proof.keyId) || !time(proof.generation) || proof.generation === 0
          || typeof proof.explicitRequest !== 'boolean' || (proof.role === 'companion' && proof.explicitRequest)
          || decode(proof.nonce, 43)?.length !== 32 || !current(proof, clock())) return null;
        const { workspaceId, role, sessionId } = proof;
        const paths = workspacePaths(ownerId, workspaceId);
        const session = await store.runTransaction((tx) => loadSession(tx, paths, role, sessionId, clock()));
        if (!sessionMatches(session, proof)) return null;
        const keySpki = decode(session.keySpki, 160);
        const publicKey = await crypto.subtle.importKey('spki', keySpki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        if (!await crypto.subtle.verify(algorithm, publicKey, signed, proofBytes(proof))) return null;
        const path = paths('deviceNonces', [role, sessionId, proof.nonce]);
        const accepted = await store.runTransaction(async (tx) => {
          const latest = await loadSession(tx, paths, role, sessionId, clock());
          const challenge = await tx.get(path);
          const now = clock();
          if (!sessionMatches(latest, proof) || latest.keySpki !== session.keySpki
            || latest.requesterId !== session.requesterId || latest.firebaseAppId !== session.firebaseAppId
            || !challenge || challenge.usedAtMs !== null || challenge.generation !== proof.generation
            || challenge.keyId !== proof.keyId || challenge.issuedAtMs !== proof.issuedAtMs
            || challenge.expiresAtMs !== proof.expiresAtMs || !current(proof, now)) return false;
          tx.set(path, { ...challenge, usedAtMs: now });
          return true;
        });
        if (!accepted || !current(proof, clock())) return null;
        return {
          role, workspaceId, ownerId, requesterId: session.requesterId, generation: proof.generation,
          explicitRequest: proof.explicitRequest,
          ...(deviceQuestionLanes[role] ? { firebaseAppId: session.firebaseAppId } : {}),
          ...(role === 'companion' ? { companionSessionId: sessionId } : { requesterSessionId: sessionId }),
        };
      } catch {
        return null;
      }
    },
  };
}
