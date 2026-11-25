// Web device enrollment (web contract §4). An owner-only nonce (30 s, single use),
// then a non-extractable WebCrypto P-256 key signs the enrollment bytes. There is
// no hardware attestation: the server checks the Google account, the App Check
// token of the named web app (HTTP layer) and possession of the key.
import { createHash, randomBytes } from 'node:crypto';

import { workspacePaths } from './authority.mjs';

export const webEnrollmentVersion = 'memoed-web-enrollment@1';
export const webEnrollmentFields = Object.freeze(['ownerId', 'workspaceId', 'sessionId', 'firebaseAppId', 'publicKey',
  'nonce', 'issuedAtMs', 'expiresAtMs']);
const nonceLifetimeMs = 30_000;
const keepMs = 24 * 60 * 60_000;
const id = (text) => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(text);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function denied(reason) {
  return Object.assign(new Error('provisioning_denied'), { code: 'provisioning_denied', reason });
}

function base64url(text, max) {
  if (typeof text !== 'string' || text.length === 0 || text.length > max || /[^A-Za-z0-9_-]/u.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

export function webEnrollmentBytes(values) {
  return new TextEncoder().encode(JSON.stringify([webEnrollmentVersion, ...webEnrollmentFields.map((field) => values[field])]));
}

export function createWebEnrollment({ store, appIds, clock = Date.now }) {
  if (typeof store?.runTransaction !== 'function' || !Array.isArray(appIds) || appIds.length === 0) {
    throw new TypeError('invalid_web_enrollment');
  }
  const apps = new Set(appIds);
  return {
    // Owner-only route (begin_web_enrollment).
    async beginEnrollment(actor, command) {
      if (!command || Object.keys(command).length !== 3 || !id(command.workspaceId) || !id(command.sessionId)) {
        throw denied('nonce_request');
      }
      const paths = workspacePaths(actor.ownerId, command.workspaceId);
      const nonce = randomBytes(32).toString('base64url');
      return store.runTransaction(async (tx) => {
        const path = paths('webEnrollmentNonces', [command.sessionId, nonce]);
        if (await tx.get(path)) throw denied('nonce_collision');
        const issuedAtMs = clock();
        if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) throw new Error('invalid_clock');
        const expiresAtMs = issuedAtMs + nonceLifetimeMs;
        tx.set(path, { issuedAtMs, expiresAtMs, deleteAfterMs: issuedAtMs + keepMs });
        return { nonce, issuedAtMs, expiresAtMs };
      });
    },
    // verifyEnrollment port of createDeviceEnrollment; evidenceId is unique per nonce.
    async verifyEnrollment({ ownerId, workspaceId, sessionId, firebaseAppId, publicKey, enrollmentProof }) {
      if (!apps.has(firebaseAppId)) throw denied('firebase_app');
      const encoded = base64url(enrollmentProof, 24_576);
      let proof;
      try { proof = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(encoded)); } catch { throw denied('proof_encoding'); }
      if (!proof || typeof proof !== 'object' || Array.isArray(proof)) throw denied('proof_encoding');
      const { signature, ...signed } = proof;
      if (Object.keys(signed).length !== webEnrollmentFields.length
        || !webEnrollmentFields.every((field) => Object.hasOwn(signed, field))) throw denied('proof_shape');
      if (signed.ownerId !== ownerId || signed.workspaceId !== workspaceId || signed.sessionId !== sessionId
        || signed.firebaseAppId !== firebaseAppId || signed.publicKey !== publicKey) throw denied('proof_binding');
      if (base64url(signed.nonce, 43)?.length !== 32) throw denied('nonce');
      const record = await store.runTransaction((tx) =>
        tx.get(workspacePaths(ownerId, workspaceId)('webEnrollmentNonces', [sessionId, signed.nonce])));
      const now = clock();
      if (!record || record.issuedAtMs !== signed.issuedAtMs || record.expiresAtMs !== signed.expiresAtMs
        || !(now >= record.issuedAtMs && now < record.expiresAtMs)) throw denied('nonce');
      const raw = base64url(signature, 86);
      let verified = false;
      try {
        const key = await crypto.subtle.importKey('spki', base64url(publicKey, 160), { name: 'ECDSA', namedCurve: 'P-256' },
          false, ['verify']);
        verified = raw?.length === 64 && await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw,
          webEnrollmentBytes(signed));
      } catch { verified = false; }
      if (!verified) throw denied('key_signature');
      return { evidenceId: 'web-enrollment:' + sha256(JSON.stringify([sessionId, signed.nonce])), expiresAtMs: record.expiresAtMs };
    },
  };
}
