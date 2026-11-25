// Production verifier for /v0/ios-question-verification (iOS contract §6):
// device-signed receipts from a session enrolled from a configured iOS app.
// Only the debug enrollment stage exists (App Attest verification is deferred),
// and it is accepted only while allowDebugEnrollment is on: turning it off also
// stops sessions enrolled while it was on.
import { createDeviceReceiptVerifier, deviceReceiptBytes } from './device-receipt.mjs';

export const iosReceiptVersion = 'memoed-ios-question-receipt@1';
export const iosObservationLimits = Object.freeze({
  evidence: 'device_signed_receipt',
  providerUsageObservedByServer: false,
  deviceKeyAttestation: 'debug',
});

export function iosReceiptBytes(values) {
  return deviceReceiptBytes(iosReceiptVersion, values);
}

export function createIosQuestionVerifier({ store, appIds, clock = Date.now, allowDebugEnrollment = false }) {
  if (!Array.isArray(appIds) || appIds.length === 0) throw new TypeError('invalid_ios_question_verifier');
  const apps = new Set(appIds);
  return createDeviceReceiptVerifier({ store, role: 'ios_requester', version: iosReceiptVersion,
    observationLimits: iosObservationLimits, clock,
    attested: (session) => apps.has(session.firebaseAppId) && allowDebugEnrollment === true
      && session.attestation?.stage === 'debug' });
}
