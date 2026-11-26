// Writes tests/vectors/web-question-vector.json from the web client's own code.
//
//   node tests/vectors/generate-web-vector.mjs <chrome-host>/apps/companion/src/cloud/web-authority.ts
//
// It imports the client module (Node strips its TypeScript types), creates a
// non-extractable WebCrypto key with createDeviceKeyPair, and runs the client's
// enrollWebDevice, createWebAuthority().post and signDeviceReceipt against a
// recording stand-in for the HTTP boundary. The vector holds the exact request
// bodies, proof headers, enrollment proof and receipt the client produced, so
// question-vectors.test.mjs can feed them to the server verifiers byte for byte.
// Synthetic identifiers only; the key is generated per run and its private half
// never leaves WebCrypto.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const clientPath = resolve(process.argv[2] ?? '');
const client = await import(pathToFileURL(clientPath));
const nowMs = 1_795_000_000_000;
const ownerId = 'synthetic-owner-web';
const workspaceId = 'synthetic-workspace-web';
const sessionId = 'synthetic-web-session';
const firebaseAppId = '1:000000000000:web:0123456789abcdef';
const requesterId = 'device-synthetic-web';
const credentials = { idToken: 'synthetic.id.token', appCheck: 'synthetic.app.check' };
const runId = '3f1c2a4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b';
const scopeDigest = 'a'.repeat(64);
const textInputSha256 = createHash('sha256').update('Which synthetic note mentions the lighthouse?').digest('hex');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const git = (...args) => {
  try { return execFileSync('git', ['-C', dirname(clientPath), ...args], { encoding: 'utf8' }).trim(); } catch { return null; }
};

const pair = await client.createDeviceKeyPair();
if (pair.privateKey.extractable) throw new Error('client key is extractable');
const key = await client.deviceKey(pair);

const exchanges = [];
let nonceCounter = 0;
const nonce = () => Buffer.alloc(32, ++nonceCounter).toString('base64url');
async function send(path, body, sentCredentials, proof) {
  const command = JSON.parse(body);
  exchanges.push({ path, body, proof, operation: command.operation });
  let result;
  if (command.operation === 'begin_web_enrollment') {
    result = { nonce: nonce(), issuedAtMs: nowMs, expiresAtMs: nowMs + 30_000 };
  } else if (command.operation === 'register_web_device') {
    result = { workspaceId, sessionId, firebaseAppId, requesterId, generation: 1 };
  } else if (command.operation === 'issue_device_challenge') {
    result = { nonce: nonce(), keyId: await client.keyIdOf(key.publicKey), generation: 1, issuedAtMs: nowMs,
      expiresAtMs: nowMs + 30_000 };
  } else {
    result = { recorded: true };
  }
  exchanges.at(-1).result = result;
  return JSON.stringify({ result });
}

await client.enrollWebDevice({ ownerId, workspaceId, sessionId, firebaseAppId, key, credentials, send, clock: () => nowMs });
const enrollmentExchange = exchanges.find((entry) => entry.operation === 'register_web_device');
const begun = exchanges.find((entry) => entry.operation === 'begin_web_enrollment').result;
const selection = JSON.parse(enrollmentExchange.body).selection;
const enrollmentProof = JSON.parse(Buffer.from(selection.enrollmentProof, 'base64url').toString('utf8'));

const authority = client.createWebAuthority({ ownerId, workspaceId, sessionId, key, credentials: async () => credentials,
  requireCurrent: () => {}, send, clock: () => nowMs, monotonic: () => 0 });
const register = { operation: 'register_scope', workspaceId, scopeId: runId, runId, scopeDigest, sourceRevision: 1,
  sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds: ['web-text-explain', 'web-text-plan'], textInputSha256 };
await authority.post(client.CONTROL_PATH, JSON.stringify(register));
await authority.post(client.CONTROL_PATH, JSON.stringify({ operation: 'snapshot', workspaceId, scopeId: runId, runId }));

const receiptValues = { ownerId, workspaceId, requesterSessionId: sessionId, generation: 1, runId, scopeDigest,
  effectId: runId + ':invoke-1', effectSha256: 'b'.repeat(64), kind: 'invoke_sdk', inputSha256: textInputSha256,
  outcome: 'sdk_returned', observedAtMs: nowMs + 1_234, inferenceSource: 'in_cloud' };
const deviceReceipt = await client.signDeviceReceipt(key, receiptValues);
const verify = { operation: 'question_verify_invocation', workspaceId, scopeId: runId, runId, scopeDigest,
  effectId: receiptValues.effectId, effectSha256: receiptValues.effectSha256, receiptSha256: await client.sha256Hex(deviceReceipt),
  deviceReceipt };
await authority.post(client.VERIFICATION_PATH, JSON.stringify(verify));

const proven = exchanges.filter((entry) => entry.proof !== null).map((entry) => {
  const challenge = exchanges[exchanges.indexOf(entry) - 1].result;
  const proof = JSON.parse(Buffer.from(entry.proof, 'base64url').toString('utf8'));
  const { signature: _signature, ...signed } = proof;
  return { path: entry.path, body: entry.body, proof: entry.proof, challenge,
    signedJson: new TextDecoder().decode(client.signedBytes(client.PROOF_VERSION, client.PROOF_FIELDS, signed)) };
});
const { signature: _enrollmentSignature, ...enrollmentSigned } = enrollmentProof;
const vector = {
  description: 'Synthetic web question vector produced by the web client code (apps/companion/src/cloud/web-authority.ts)',
  client: { file: 'apps/companion/src/cloud/web-authority.ts', sha256: sha256(readFileSync(clientPath)),
    commit: git('rev-parse', 'HEAD'), uncommittedChanges: git('status', '--porcelain', '--', clientPath) !== '',
    ran: ['createDeviceKeyPair', 'deviceKey', 'enrollWebDevice', 'createWebAuthority().post', 'signDeviceReceipt', 'signedBytes'] },
  nowMs, ownerId, workspaceId, sessionId, firebaseAppId, requesterId, publicKey: key.publicKey,
  enrollment: { nonce: begun.nonce, issuedAtMs: begun.issuedAtMs, expiresAtMs: begun.expiresAtMs,
    body: enrollmentExchange.body,
    signedJson: new TextDecoder().decode(client.signedBytes(client.ENROLLMENT_VERSION,
      ['ownerId', 'workspaceId', 'sessionId', 'firebaseAppId', 'publicKey', 'nonce', 'issuedAtMs', 'expiresAtMs'], enrollmentSigned)) },
  proofs: proven,
  receipt: { ...receiptValues, version: client.RECEIPT_VERSION, deviceReceipt, receiptSha256: verify.receiptSha256,
    signedJson: new TextDecoder().decode(client.signedBytes(client.RECEIPT_VERSION, client.RECEIPT_FIELDS, receiptValues)),
    textInputSha256 },
};
const target = new URL('./web-question-vector.json', import.meta.url);
writeFileSync(target, JSON.stringify(vector, null, 2) + '\n');
console.log(JSON.stringify({ written: target.pathname, proofs: proven.length }));
