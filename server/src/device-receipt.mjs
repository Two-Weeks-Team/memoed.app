// Device-signed question receipts, shared by the Android, iOS and web lanes.
//
// approveScope: the authority has already bound the grant to the scope digest,
// input digest (typed text or voice audio), deadline and policy digests. The
// lane's attested() check admits it only for a current session of that lane.
//
// readObservation: the device sends a receipt signed with its enrolled key. The
// server checks the receipt bytes against the bound receiptSha256, the
// signature, the grant's input digest, the effect binding and the session. The
// request itself already passed Firebase ID token, App Check bound to the
// enrolled app, and a single-use device proof; the authority records the
// receipt as single-use evidence.
//
// Limit: this is the device's signed statement. The server does not observe the
// provider call or its consumption independently.
import { createHash } from 'node:crypto';

import { deviceQuestionLanes, workspacePaths } from './authority.mjs';

export const receiptFields = Object.freeze([
  'ownerId', 'workspaceId', 'requesterSessionId', 'generation', 'runId', 'scopeDigest',
  'effectId', 'effectSha256', 'kind', 'inputSha256', 'outcome', 'observedAtMs',
]);
const outcomes = new Map([['measure_input', 'input_measured'], ['invoke_sdk', 'sdk_returned']]);
const clockSkewMs = 30_000;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

export function deviceReceiptBytes(version, values, fields = receiptFields) {
  return new TextEncoder().encode(JSON.stringify([version, ...fields.map((field) => values[field])]));
}

function decode(text, max) {
  if (typeof text !== 'string' || text.length === 0 || text.length > max || /[^A-Za-z0-9_-]/u.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

function inputDigest(grant) {
  return grant.captureMediaSha256 ?? grant.textInputSha256 ?? grant.pttAudioSha256;
}

// role selects the lane's session and grant records; version is the receipt's signed label;
// attested(session, binding) is the lane's session check (key provenance, app, revocation).
export function createDeviceReceiptVerifier({ store, role, version, fields = receiptFields, attested, observationLimits,
  grantAllowed = () => true, clock = Date.now }) {
  const lane = deviceQuestionLanes[role];
  if (typeof store?.runTransaction !== 'function' || !lane || typeof version !== 'string'
    || typeof attested !== 'function' || !observationLimits) throw new TypeError('invalid_device_receipt_verifier');

  async function load(binding) {
    const paths = workspacePaths(binding.ownerId, binding.workspaceId);
    return store.runTransaction(async (tx) => ({
      session: await tx.get(paths(lane.sessions, binding.requesterSessionId)),
      grant: await tx.get(paths(lane.grants, binding.runId)),
    }));
  }

  function current(session, binding) {
    return session?.revoked === false && session.requesterId === binding.requesterId
      && session.generation === binding.generation && attested(session) === true
      && (session.expiresAtMs === undefined || clock() < session.expiresAtMs);
  }

  return {
    observationLimits: Object.freeze({ ...observationLimits }),
    async approveScope(binding) {
      const { session } = await load(binding);
      const input = inputDigest(binding);
      return current(session, binding) && typeof input === 'string' && /^[0-9a-f]{64}$/u.test(input)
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
      if (raw?.length !== 64 || Object.keys(signed).length !== fields.length
        || !fields.every((field) => Object.hasOwn(signed, field))) return null;
      const sourceAware = fields.includes('inferenceSource');
      const { session, grant } = await load(binding);
      if (!current(session, binding) || grant?.requesterSessionId !== binding.requesterSessionId
        || grant.generation !== binding.generation || grant.scopeDigest !== binding.scopeDigest || !grantAllowed(grant)) return null;
      const androidHybrid = role === 'android_requester' && grant.androidHybrid === true;
      const localUnavailable = androidHybrid && sourceAware && binding.androidHybridPlan === true
        && binding.androidHybridMode === 'prefer_on_device' && binding.kind === 'measure_input'
        && signed.outcome === 'input_measurement_failed';
      if (sourceAware && (!(role === 'web_requester' || androidHybrid) || (binding.kind === 'measure_input'
        ? signed.inferenceSource !== null : !['on_device', 'in_cloud'].includes(signed.inferenceSource)))) return null;
      const now = clock();
      const matches = signed.ownerId === binding.ownerId && signed.workspaceId === binding.workspaceId
        && signed.requesterSessionId === binding.requesterSessionId && signed.generation === binding.generation
        && signed.runId === binding.runId && signed.scopeDigest === binding.scopeDigest
        && signed.effectId === binding.effectId && signed.effectSha256 === binding.effectSha256
        && signed.kind === binding.kind && signed.outcome === (localUnavailable ? 'input_measurement_failed'
          : androidHybrid && binding.androidHybridPlan === true && binding.kind === 'invoke_sdk'
            ? 'sdk_typed_plan_returned_v2' : outcomes.get(binding.kind))
        && signed.inputSha256 === inputDigest(grant) && Number.isSafeInteger(signed.observedAtMs)
        && signed.observedAtMs >= binding.admittedAtMs - clockSkewMs && signed.observedAtMs <= now + clockSkewMs;
      if (!matches) return null;
      const spki = decode(session.publicKey, 160);
      let verified = false;
      try {
        const key = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        verified = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw, deviceReceiptBytes(version, signed, fields));
      } catch { verified = false; }
      if (!verified) return null;
      // observedAtMs is when the server accepted the receipt, not a provider observation.
      const invocation = sourceAware ? { inferenceSource: signed.inferenceSource,
        observedLocal: signed.inferenceSource === 'on_device' ? 1 : 0, observedCloud: signed.inferenceSource === 'in_cloud' ? 1 : 0 }
        : { observedCloud: 1 };
      return { evidenceId: 'receipt:' + sha256(deviceReceipt), observedAtMs: clock(), kind: binding.kind,
        bindingSha256: binding.bindingSha256, ...(binding.kind === 'invoke_sdk' ? invocation : {}),
        ...(localUnavailable ? { localUnavailable: true } : {}) };
    },
  };
}
