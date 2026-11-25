// Production verifier for /v0/android-question-verification.
//
// approveScope: the authority has already bound the grant to the scope digest,
// input digest (typed text or voice audio), deadline and policy digests. This
// port admits it only for a current Android session whose key was enrolled by
// hardware Key Attestation from a configured app.
//
// readObservation: the device sends a receipt signed with its enrolled key. The
// server checks the receipt bytes against the bound receiptSha256, the
// signature, the grant's input digest, the effect binding and the session. The
// request itself already passed Firebase ID token, Android App Check bound to
// the enrolled app, and a single-use device proof; the authority records the
// receipt as single-use evidence.
//
// Limit: this is the device's signed statement. The server does not observe the
// provider call or its consumption independently.
import { createHash } from 'node:crypto';

import { workspacePaths } from './authority.mjs';

export const receiptVersion = 'memoed-android-question-receipt@1';
export const receiptFields = Object.freeze([
  'ownerId', 'workspaceId', 'requesterSessionId', 'generation', 'runId', 'scopeDigest',
  'effectId', 'effectSha256', 'kind', 'inputSha256', 'outcome', 'observedAtMs',
]);
export const observationLimits = Object.freeze({
  evidence: 'device_signed_receipt',
  providerUsageObservedByServer: false,
});
const outcomes = new Map([['measure_input', 'input_measured'], ['invoke_sdk', 'sdk_returned']]);
const clockSkewMs = 30_000;
const attestedLevels = new Set(['trusted_environment', 'strongbox']);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function receiptBytes(values) {
  return new TextEncoder().encode(JSON.stringify([receiptVersion, ...receiptFields.map((field) => values[field])]));
}

function decode(text, max) {
  if (typeof text !== 'string' || text.length === 0 || text.length > max || /[^A-Za-z0-9_-]/u.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

function inputDigest(grant) {
  return grant.textInputSha256 ?? grant.pttAudioSha256;
}

// allowUnverifiedBoot mirrors the enrollment relaxation. When it is off, a session
// is accepted only if its enrollment recorded a locked bootloader and Verified boot,
// so turning the relaxation off also stops sessions enrolled while it was on.
export function createAndroidQuestionVerifier({ store, apps, clock = Date.now, allowUnverifiedBoot = false }) {
  if (typeof store?.runTransaction !== 'function' || !Array.isArray(apps) || apps.length === 0) {
    throw new TypeError('invalid_android_question_verifier');
  }
  const packageByApp = new Map(apps.map((app) => [app.firebaseAppId, app.packageName]));

  async function load(binding) {
    const paths = workspacePaths(binding.ownerId, binding.workspaceId);
    return store.runTransaction(async (tx) => ({
      session: await tx.get(paths('androidDeviceSessions', binding.requesterSessionId)),
      grant: await tx.get(paths('androidQuestionScopes', binding.runId)),
    }));
  }

  function attested(session, binding) {
    return session?.revoked === false && session.requesterId === binding.requesterId
      && session.generation === binding.generation && attestedLevels.has(session.attestation?.securityLevel)
      && packageByApp.get(session.firebaseAppId) === session.attestation.packageName
      && (allowUnverifiedBoot || (session.attestation.deviceLocked === true && session.attestation.verifiedBootState === 'verified'));
  }

  return {
    observationLimits,
    async approveScope(binding) {
      const { session } = await load(binding);
      const input = binding.textInputSha256 ?? binding.pttAudioSha256;
      return attested(session, binding) && typeof input === 'string' && /^[0-9a-f]{64}$/u.test(input)
        && Array.isArray(binding.policyIds) && binding.policyIds.length === binding.policyDigests?.length
        && Number.isSafeInteger(binding.deadlineMs) && binding.deadlineMs > clock();
    },
    async readObservation(binding, deviceReceipt) {
      if (typeof deviceReceipt !== 'string' || sha256(deviceReceipt) !== binding.receiptSha256) return null;
      const bytes = decode(deviceReceipt, 4_096);
      if (!bytes) return null;
      let receipt;
      try { receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return null; }
      const { signature, ...signed } = receipt ?? {};
      const raw = decode(signature, 86);
      if (raw?.length !== 64 || Object.keys(signed).length !== receiptFields.length
        || !receiptFields.every((field) => Object.hasOwn(signed, field))) return null;
      const { session, grant } = await load(binding);
      if (!attested(session, binding) || grant?.requesterSessionId !== binding.requesterSessionId
        || grant.generation !== binding.generation || grant.scopeDigest !== binding.scopeDigest) return null;
      const now = clock();
      const matches = signed.ownerId === binding.ownerId && signed.workspaceId === binding.workspaceId
        && signed.requesterSessionId === binding.requesterSessionId && signed.generation === binding.generation
        && signed.runId === binding.runId && signed.scopeDigest === binding.scopeDigest
        && signed.effectId === binding.effectId && signed.effectSha256 === binding.effectSha256
        && signed.kind === binding.kind && signed.outcome === outcomes.get(binding.kind)
        && signed.inputSha256 === inputDigest(grant) && Number.isSafeInteger(signed.observedAtMs)
        && signed.observedAtMs >= binding.admittedAtMs - clockSkewMs && signed.observedAtMs <= now + clockSkewMs;
      if (!matches) return null;
      const spki = decode(session.publicKey, 160);
      let verified = false;
      try {
        const key = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        verified = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, receiptBytes(signed));
      } catch { verified = false; }
      if (!verified) return null;
      // observedAtMs is when the server accepted the receipt, not a provider observation.
      return { evidenceId: 'receipt:' + sha256(deviceReceipt), observedAtMs: clock(), kind: binding.kind,
        bindingSha256: binding.bindingSha256, ...(binding.kind === 'invoke_sdk' ? { observedCloud: 1 } : {}) };
    },
  };
}
