// Production verifier for /v0/android-question-verification: device-signed
// receipts (device-receipt.mjs) from a session whose key was enrolled by
// hardware Key Attestation from a configured app.
import { createDeviceReceiptVerifier, deviceReceiptBytes, receiptFields } from './device-receipt.mjs';

export { receiptFields };
export const receiptVersion = 'memoed-android-question-receipt@1';
export const hybridReceiptVersion = 'memoed-android-question-receipt@2';
export const hybridReceiptFields = Object.freeze([...receiptFields, 'inferenceSource']);
export const observationLimits = Object.freeze({
  evidence: 'device_signed_receipt',
  providerUsageObservedByServer: false,
});
const attestedLevels = new Set(['trusted_environment', 'strongbox']);

export function receiptBytes(values) {
  return deviceReceiptBytes(receiptVersion, values);
}

export function hybridReceiptBytes(values) {
  return deviceReceiptBytes(hybridReceiptVersion, values, hybridReceiptFields);
}

// allowUnverifiedBoot mirrors the enrollment relaxation. When it is off, a session
// is accepted only if its enrollment recorded a locked bootloader and Verified boot,
// so turning the relaxation off also stops sessions enrolled while it was on.
export function createAndroidQuestionVerifier({ store, apps, clock = Date.now, allowUnverifiedBoot = false }) {
  if (typeof store?.runTransaction !== 'function' || !Array.isArray(apps) || apps.length === 0) {
    throw new TypeError('invalid_android_question_verifier');
  }
  const packageByApp = new Map(apps.map((app) => [app.firebaseAppId, app.packageName]));
  const options = { store, role: 'android_requester', observationLimits, clock,
    attested: (session) => attestedLevels.has(session.attestation?.securityLevel)
      && packageByApp.get(session.firebaseAppId) === session.attestation.packageName
      && (allowUnverifiedBoot || (session.attestation.deviceLocked === true && session.attestation.verifiedBootState === 'verified')) };
  const hybrid = createDeviceReceiptVerifier({ ...options, version: hybridReceiptVersion, fields: hybridReceiptFields,
    grantAllowed: (grant) => grant.androidHybrid === true });
  const legacy = createDeviceReceiptVerifier({ ...options, version: receiptVersion,
    grantAllowed: (grant) => grant.androidHybrid !== true });
  return { ...hybrid, async readObservation(binding, receipt) {
    return await hybrid.readObservation(binding, receipt) ?? await legacy.readObservation(binding, receipt);
  } };
}
