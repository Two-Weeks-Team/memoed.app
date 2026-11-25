// Cross-language check of the Kotlin-generated question receipt vector against the server verifier.
//
//   MEMOED_SERVER_SRC=<repo>/server/src node --test apps/android/tests/question-receipt-vector.test.mjs
//
// The vector (apps/android/app/src/test/resources/android-question-receipt-vector.json) is written by
// AndroidQuestionReceiptTest from AndroidQuestionReceipt.kt. This test imports the server's own
// android-receipt.mjs (receiptBytes and createAndroidQuestionVerifier) and authority.mjs (workspacePaths), so it
// needs a server tree that contains them (MEMOED_SERVER_SRC, default <repo>/server/src). Synthetic data only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const serverSrc = resolve(process.env.MEMOED_SERVER_SRC ?? join(here, '../../../server/src'));
const receiptModule = join(serverSrc, 'android-receipt.mjs');
if (!existsSync(receiptModule)) throw new Error(`android-receipt.mjs not found under ${serverSrc}; set MEMOED_SERVER_SRC`);
const { receiptBytes, receiptFields, receiptVersion, createAndroidQuestionVerifier } = await import(pathToFileURL(receiptModule));
const { workspacePaths } = await import(pathToFileURL(join(serverSrc, 'authority.mjs')));

const vector = JSON.parse(readFileSync(join(here, '../app/src/test/resources/android-question-receipt-vector.json'), 'utf8'));
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const firebaseAppId = '1:000000000000:android:0000000000000000';
const packageName = 'co.twoweeks.memoedagent.debug';

function harness(overrides = {}) {
  const paths = workspacePaths(vector.ownerId, vector.workspaceId);
  const documents = new Map([
    [paths('androidDeviceSessions', vector.requesterSessionId), {
      publicKey: vector.publicKeySpki, firebaseAppId, requesterId: 'device-synthetic', generation: vector.generation,
      revoked: false, attestation: { securityLevel: 'trusted_environment', packageName, attestationVersion: 300,
        deviceLocked: true, verifiedBootState: 'verified' },
    }],
    [paths('androidQuestionScopes', vector.runId), {
      requesterSessionId: vector.requesterSessionId, generation: vector.generation, scopeDigest: vector.scopeDigest,
      textInputSha256: vector.inputSha256,
    }],
  ]);
  const store = { runTransaction: async (work) => work({ get: async (path) => structuredClone(documents.get(path) ?? null) }) };
  const verifier = createAndroidQuestionVerifier({ store, apps: [{ firebaseAppId, packageName }],
    clock: () => vector.observedAtMs + 1_000 });
  const binding = {
    kind: vector.kind, ownerId: vector.ownerId, requesterId: 'device-synthetic', requesterSessionId: vector.requesterSessionId,
    generation: vector.generation, workspaceId: vector.workspaceId, runId: vector.runId, scopeDigest: vector.scopeDigest,
    effectId: vector.effectId, effectSha256: vector.effectSha256, receiptSha256: vector.receiptSha256,
    admittedAtMs: vector.observedAtMs - 500, deadlineMs: vector.observedAtMs + 40_000, bindingSha256: 'd'.repeat(64),
    ...overrides,
  };
  return { verifier, binding };
}

test('the Kotlin signed bytes are the server receiptBytes', () => {
  assert.equal(receiptVersion, vector.version);
  const values = Object.fromEntries(receiptFields.map((field) => [field, vector[field]]));
  assert.equal(Buffer.from(receiptBytes(values)).toString('utf8'), vector.signedJson);
});

test('the Kotlin quoting equals JSON.stringify', () => {
  assert.equal(vector.escapeKotlin, JSON.stringify(vector.escapeInput));
});

test('the Kotlin receipt digest is the SHA-256 of the deviceReceipt string', () => {
  assert.equal(vector.receiptSha256, sha256(vector.deviceReceipt));
});

test('the server verifier accepts the Kotlin receipt', async () => {
  const { verifier, binding } = harness();
  const observation = await verifier.readObservation(binding, vector.deviceReceipt);
  assert.ok(observation, 'readObservation returned null');
  assert.equal(observation.evidenceId, 'receipt:' + vector.receiptSha256);
  assert.equal(observation.kind, vector.kind);
  assert.equal(observation.observedCloud, 1);
  assert.equal(observation.bindingSha256, binding.bindingSha256);
});

test('the server verifier refuses a changed receipt or binding', async () => {
  const decoded = JSON.parse(Buffer.from(vector.deviceReceipt, 'base64url').toString('utf8'));
  const tampered = Buffer.from(JSON.stringify({ ...decoded, observedAtMs: decoded.observedAtMs + 1 })).toString('base64url');
  const cases = [
    [harness({ receiptSha256: sha256(tampered) }), tampered],
    [harness({ effectSha256: 'e'.repeat(64) }), vector.deviceReceipt],
    [harness({ receiptSha256: 'f'.repeat(64) }), vector.deviceReceipt],
    [harness({ kind: 'measure_input' }), vector.deviceReceipt],
  ];
  for (const [{ verifier, binding }, receipt] of cases) {
    assert.equal(await verifier.readObservation(binding, receipt), null);
  }
});
