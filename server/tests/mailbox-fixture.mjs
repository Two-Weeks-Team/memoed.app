import { createHash, randomUUID } from 'node:crypto';
import { registrationProofBytes } from '../src/provisioning.mjs';

export const digest = (text) => createHash('sha256').update(text).digest('hex');
export const base64 = (value) => Buffer.from(value).toString('base64url');
export const p256 = { name: 'ECDSA', namedCurve: 'P-256' };
export const signatureAlgorithm = { name: 'ECDSA', hash: 'SHA-256' };
export const policy = {
  id: 'windows-relay', digest: digest('windows relay policy'), workflow: 'text_goal', task: 'plan', attempts: 1,
  cloudAttempts: 1, countTokens: true,
  relay: { surface: 'firebase_web', sdkVersion: '13.3.0', transportId: 'chrome-document-companion-v1',
    requestedMode: 'only_in_cloud', modelProfileId: 'synthetic', modelConfigDigest: 'synthetic-v1',
    modelProfileSha256: digest('synthetic model') },
};

export async function enrollMailbox(call, { workspaceId = randomUUID(), suffix = '', extractableRequesterFixture = false } = {}) {
  const selection = { workspaceId, origin: 'https://windows.memoed.test', context: 'windows_runtime',
    requesterSessionId: 'windows' + suffix, companionSessionId: 'chrome' + suffix, companionOrigin: 'https://chrome.memoed.test' };
  const [requesterKey, companionKey] = await Promise.all([extractableRequesterFixture, false]
    .map((extractable) => crypto.subtle.generateKey(p256, extractable, ['sign', 'verify'])));
  selection.requesterPublicKey = base64(await crypto.subtle.exportKey('spki', requesterKey.publicKey));
  selection.companionPublicKey = base64(await crypto.subtle.exportKey('spki', companionKey.publicKey));
  const intent = await call({ operation: 'begin_provisioning', selection });
  const enrolled = await call({ operation: 'confirm_provisioning', proof: {
    workspaceId, ...intent, confirmation: intent.fingerprint,
    requesterSignature: base64(await crypto.subtle.sign(signatureAlgorithm, requesterKey.privateKey, registrationProofBytes(intent, 'requester'))),
    companionSignature: base64(await crypto.subtle.sign(signatureAlgorithm, companionKey.privateKey, registrationProofBytes(intent, 'companion'))),
  } });
  const request = { ...enrolled, workspaceId, role: 'requester', key: requesterKey.privateKey, sessionId: selection.requesterSessionId };
  const companion = { ...enrolled, workspaceId, role: 'companion', key: companionKey.privateKey, sessionId: selection.companionSessionId };
  const invoke = (command, who = request) => call({ workspaceId, ...command }, who);
  return { invoke, request, companion };
}

export async function setupMailbox(call, now = 1000, extractableRequesterFixture = false) {
  const { invoke, request, companion } = await enrollMailbox(call, { extractableRequesterFixture });
  const { workspaceId } = request;
  const scopeId = 'scope';
  const scopeDigest = digest('user selected scope');
  const runId = 'run';
  const requestKey = 'goal-request';
  const scope = await invoke({ operation: 'register_scope', scopeId, scopeDigest, sourceRevision: 1, sourceVersions: [],
    cloudAi: true, sync: false, share: false, policyIds: [policy.id] });
  const deadlineMs = now + 900_000;
  const lease = await invoke({ operation: 'acquire_lease', scopeId, runId, requestKey, deadlineMs, goalId: 'goal', workflow: 'text_goal' });
  const { capability } = await invoke({ operation: 'issue_capability', claim: {
    operation: 'claim_measurement', policyId: policy.id, idempotencyKey: 'one-measurement', sourceVersions: [],
    effectSha256: digest('synthetic measure effect'), binding: { workspaceId, scopeId, requestKey, requesterId: request.requesterId,
      runId, effectId: 'run:2', stepIndex: 0, leaseGeneration: lease.generation, scopeDigest, epoch: scope.epoch,
      sourceRevision: scope.sourceRevision, serverSequence: scope.serverSequence, payloadSha256: digest('synthetic payload'),
      policyDigest: policy.digest, deadlineMs },
  } });
  return { invoke, request, companion, capability };
}

export async function encryptedSample(text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return { envelope: { version: 1, iv: base64(iv), ciphertext: base64(ciphertext) },
    key: base64(await crypto.subtle.exportKey('raw', key)) };
}
