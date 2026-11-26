// Production verifier for /v0/web-question-verification (web contract §6.1):
// device-signed receipts from a WebCrypto key enrolled from a configured web app.
// There is no hardware attestation: the server checks the session is current and
// its app is still allowed. The non-extractable key is the browser's promise.
import { createDeviceReceiptVerifier, deviceReceiptBytes, receiptFields } from './device-receipt.mjs';

export const webReceiptVersion = 'memoed-web-question-receipt@2';
const legacyVersion = 'memoed-web-question-receipt@1';
const webReceiptFields = Object.freeze([...receiptFields, 'inferenceSource']);
export const webObservationLimits = Object.freeze({
  evidence: 'device_signed_receipt',
  providerUsageObservedByServer: false,
});

export function webReceiptBytes(values) {
  return deviceReceiptBytes(webReceiptVersion, values, webReceiptFields);
}

export function createWebQuestionVerifier({ store, appIds, clock = Date.now }) {
  if (!Array.isArray(appIds) || appIds.length === 0) throw new TypeError('invalid_web_question_verifier');
  const apps = new Set(appIds);
  const options = { store, role: 'web_requester', observationLimits: webObservationLimits, clock,
    attested: (session) => apps.has(session.firebaseAppId) };
  const current = createDeviceReceiptVerifier({ ...options, version: webReceiptVersion, fields: webReceiptFields });
  const legacy = createDeviceReceiptVerifier({ ...options, version: legacyVersion });
  // Old open tabs retain conservative cloud-only accounting; they do not gain an inferred SDK source.
  return { ...current, async readObservation(binding, receipt) {
    return await current.readObservation(binding, receipt) ?? await legacy.readObservation(binding, receipt);
  } };
}
