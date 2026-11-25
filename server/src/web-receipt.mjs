// Production verifier for /v0/web-question-verification (web contract §6.1):
// device-signed receipts from a WebCrypto key enrolled from a configured web app.
// There is no hardware attestation: the server checks the session is current and
// its app is still allowed. The non-extractable key is the browser's promise.
import { createDeviceReceiptVerifier, deviceReceiptBytes } from './device-receipt.mjs';

export const webReceiptVersion = 'memoed-web-question-receipt@1';
export const webObservationLimits = Object.freeze({
  evidence: 'device_signed_receipt',
  providerUsageObservedByServer: false,
});

export function webReceiptBytes(values) {
  return deviceReceiptBytes(webReceiptVersion, values);
}

export function createWebQuestionVerifier({ store, appIds, clock = Date.now }) {
  if (!Array.isArray(appIds) || appIds.length === 0) throw new TypeError('invalid_web_question_verifier');
  const apps = new Set(appIds);
  return createDeviceReceiptVerifier({ store, role: 'web_requester', version: webReceiptVersion,
    observationLimits: webObservationLimits, clock, attested: (session) => apps.has(session.firebaseAppId) });
}
