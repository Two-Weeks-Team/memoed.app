// iOS device enrollment (iOS contract §3.2). An owner-only challenge, then a
// Secure Enclave (or simulator software) P-256 key proves possession by signing
// the enrollment bytes. Only the debug stage exists: the server checks the
// signature, not where the key lives, so it admits debug enrollments only while
// allowDebugEnrollment is on. App Attest verification (stage app_attest) is
// deferred and refused.
import { createHash, randomBytes } from 'node:crypto';

import { workspacePaths } from './authority.mjs';

export const iosEnrollmentVersion = 'memoed-ios-enrollment@1';
const challengeLifetimeMs = 120_000; // the Android enrollment challenge lifetime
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

export function iosEnrollmentBytes({ ownerId, workspaceId, sessionId, firebaseAppId, publicKey, challenge, stage }) {
  return new TextEncoder().encode(JSON.stringify([iosEnrollmentVersion, ownerId, workspaceId, sessionId, firebaseAppId,
    publicKey, challenge, stage]));
}

export function createIosEnrollment({ store, appIds, allowDebugEnrollment = false, clock = Date.now }) {
  if (typeof store?.runTransaction !== 'function' || !Array.isArray(appIds) || appIds.length === 0
    || typeof allowDebugEnrollment !== 'boolean') throw new TypeError('invalid_ios_enrollment');
  const apps = new Set(appIds);
  return {
    // Owner-only route: one challenge per enrollment attempt, valid for 120 s.
    async issueChallenge(actor, command) {
      if (!command || Object.keys(command).length !== 3 || !id(command.workspaceId) || !id(command.sessionId)) {
        throw denied('challenge_request');
      }
      const paths = workspacePaths(actor.ownerId, command.workspaceId);
      const challenge = randomBytes(32).toString('base64url');
      return store.runTransaction(async (tx) => {
        const path = paths('iosEnrollmentChallenges', challenge);
        if (await tx.get(path)) throw denied('challenge_collision');
        const issuedAtMs = clock();
        if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) throw new Error('invalid_clock');
        const expiresAtMs = issuedAtMs + challengeLifetimeMs;
        tx.set(path, { sessionId: command.sessionId, issuedAtMs, expiresAtMs, deleteAfterMs: issuedAtMs + keepMs });
        return { challenge, issuedAtMs, expiresAtMs };
      });
    },
    // verifyEnrollment port of createDeviceEnrollment. evidenceId is unique per challenge,
    // so the enrollment transaction admits each challenge once.
    async verifyEnrollment({ ownerId, workspaceId, sessionId, firebaseAppId, publicKey, enrollmentProof }) {
      if (!apps.has(firebaseAppId)) throw denied('firebase_app');
      const encoded = base64url(enrollmentProof, 24_576);
      let proof;
      try { proof = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(encoded)); } catch { throw denied('proof_encoding'); }
      if (!proof || typeof proof !== 'object' || Array.isArray(proof)) throw denied('proof_encoding');
      if (proof.stage === 'app_attest') throw denied('app_attest_unsupported');
      if (proof.stage !== 'debug' || Object.keys(proof).length !== 3 || !Object.hasOwn(proof, 'challenge')
        || !Object.hasOwn(proof, 'keySignature')) throw denied('proof_shape');
      if (!allowDebugEnrollment) throw denied('debug_stage_disabled');
      const { challenge, keySignature } = proof;
      if (base64url(challenge, 43)?.length !== 32) throw denied('challenge');
      const record = await store.runTransaction((tx) => tx.get(workspacePaths(ownerId, workspaceId)('iosEnrollmentChallenges', challenge)));
      const now = clock();
      if (record?.sessionId !== sessionId || !(now >= record.issuedAtMs && now < record.expiresAtMs)) throw denied('challenge');
      const signature = base64url(keySignature, 86);
      let verified = false;
      try {
        const key = await crypto.subtle.importKey('spki', base64url(publicKey, 160), { name: 'ECDSA', namedCurve: 'P-256' },
          false, ['verify']);
        verified = signature?.length === 64 && await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature,
          iosEnrollmentBytes({ ownerId, workspaceId, sessionId, firebaseAppId, publicKey, challenge, stage: 'debug' }));
      } catch { verified = false; }
      if (!verified) throw denied('key_signature');
      return { evidenceId: 'ios-enrollment:' + sha256(challenge), expiresAtMs: record.expiresAtMs,
        attestation: { stage: 'debug' } };
    },
  };
}
