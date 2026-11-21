import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as ai from 'firebase/ai';
import { memoryIndexedDB } from '../../../scripts/core/sdk-smoke/memory-indexeddb.mjs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  canonicalJson, createHmacCapabilityAuthenticator, createLocalCapabilityVerifier, createServerCapabilityVerifier,
  createCompanionSession, openCompanionStore, sha256Hex, signCapability, TRANSPORT_ID,
} from '../src/sdk-session.ts';
import { verifyServerCapability } from '../../../server/authority/capability-wire.mjs';
import { signServerCapability } from '../../../server/src/relay.mjs';

const cli = fileURLToPath(new URL('../../../target/debug/' + (process.platform === 'win32' ? 'memoed-cli.exe' : 'memoed-cli'), import.meta.url));
const core = (request) => JSON.parse(execFileSync(cli, { input: JSON.stringify(request), timeout: 5000 }));
const fixture = JSON.parse(readFileSync(new URL('../../../fixtures/core/runtime-begin.json', import.meta.url), 'utf8'));
const scopeDigest = await sha256Hex('test scope');
const sender = { origin: 'chrome-extension://' + 'a'.repeat(32), context: 'chrome_extension' };
const subject = {
  ...sender, ownerId: fixture.spec.ownerId, workspaceId: 'workspace-a', requesterId: 'device-a', requesterSessionId: 'requester-session-a',
  companionSessionId: 'companion-session-a', companionOrigin: 'https://companion.memoed.test',
};
const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);

function measureEffect() {
  const input = structuredClone(fixture);
  input.spec.scope.digest = scopeDigest;
  input.configuration.transportId = TRANSPORT_ID;
  input.configuration.host.companionApi = true;
  const started = core(input);
  assert.equal(started.ok, true);
  const { state, effect } = started.result;
  const advanced = core({
    schemaVersion: 1, operation: 'runtime_advance', state, expectedRevision: state.revision, nowMs: 1100,
    authority: { ownerId: input.spec.ownerId, scopeDigest, epoch: 1, sourceRevision: 1, sourceVersions: [],
      cloudAi: true, sync: false, share: false, deleted: false, observedAtMs: 1100, leaseGeneration: 1, serverSequence: 1 },
    event: { type: 'authority_refreshed', effectId: effect.id },
  });
  assert.equal(advanced.ok, true);
  assert.equal(advanced.result.effect.kind, 'measure_input');
  return advanced.result.effect;
}

async function fields(effect) {
  const request = effect.request;
  return {
    ...subject, version: 2, keyId: 'signer-a', authorizationId: 'authority-measurement',
    reservationId: request.reservationId, runId: request.runId, effectId: effect.id, sdkVersion: request.sdkVersion,
    transportId: request.transportId, surface: request.surface, kind: effect.kind,
    policyDigest: await sha256Hex('test policy'), effectSha256: await sha256Hex(canonicalJson(effect)),
    payloadSha256: request.payload.sha256, scopeDigest: request.scopeDigest, leaseGeneration: request.leaseGeneration,
    epoch: request.epoch, sourceRevision: request.sourceRevision, issuedAtMs: 1100, expiresAtMs: 1500,
    deadlineMs: request.deadlineMs, requestedMode: request.mode, modelProfileId: request.modelProfile.id,
    modelConfigDigest: request.modelProfile.configDigest, nonce: 'a'.repeat(24),
  };
}

test('the actual Core measurement is verified with the provisioning pair and ECDSA key', async () => {
  const effect = measureEffect();
  const capability = await signServerCapability(keys.privateKey, await fields(effect));
  const keyring = new Map([['signer-a', keys.publicKey]]);
  const verifier = createServerCapabilityVerifier({ subject, keys: keyring });
  assert.equal(await verifier.verify({ effect, capability }, sender, 1200), null);
  assert.equal(await verifier.verify({ effect, capability }, sender, capability.expiresAtMs), 'capability_forged');
  assert.equal(await verifier.verify({ effect, capability },
    { ...sender, origin: 'chrome-extension://' + 'b'.repeat(32) }, 1200), 'sender_origin');
  for (const override of [{ requesterSessionId: 'other' }, { companionSessionId: 'other' }, { workspaceId: 'other' }]) {
    const other = await signServerCapability(keys.privateKey, { ...await fields(effect), ...override });
    assert.equal(await verifier.verify({ effect, capability: other }, sender, 1200), 'capability_forged');
  }
  const wrongConfig = await signServerCapability(keys.privateKey, { ...await fields(effect), modelConfigDigest: 'different-config' });
  assert.equal(await verifier.verify({ effect, capability: wrongConfig }, sender, 1200), 'binding_mismatch');
  keyring.delete('signer-a');
  assert.equal(await verifier.verify({ effect, capability }, sender, 1200), 'capability_forged');
});

test('the same effect still accepts an independently verified local capability', async () => {
  const effect = measureEffect();
  const { workspaceId, requesterId, requesterSessionId, companionSessionId, companionOrigin, keyId, authorizationId,
    reservationId, policyDigest, modelProfileId, modelConfigDigest, leaseGeneration, issuedAtMs, ...shared } = await fields(effect);
  const localKey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const capability = await signCapability(localKey, { ...shared, version: 1 });
  const verifier = createLocalCapabilityVerifier({
    ownerId: subject.ownerId, allowedOrigins: [subject.origin], authenticate: createHmacCapabilityAuthenticator(localKey),
  });
  assert.equal(await verifier.verify({ effect, capability }, sender, 1200), null);
});

globalThis.indexedDB = memoryIndexedDB();

for (const scenario of ['no port', 'denied', 'expires after await', 'authorized']) {
  test('signed capability guards the actual SDK port when ' + scenario, async () => {
    const effect = measureEffect();
    const capability = await signServerCapability(keys.privateKey, await fields(effect));
    const verifier = createServerCapabilityVerifier({ subject, keys: new Map([['signer-a', keys.publicKey]]) });
    const store = await openCompanionStore({ ownerId: subject.ownerId, database: 'signed-gate-' + scenario });
    let requests = 0, authorizations = 0, now = 1200;
    const session = await createCompanionSession({
      ownerId: subject.ownerId, sdkVersion: '13.3.0', store, verifier,
      clock: () => now,
      environment: { top: 'window', self: 'window', isSecureContext: true, location: { origin: subject.companionOrigin },
        navigator: { userAgentData: { brands: [{ brand: 'Google Chrome', version: '157' }] } } },
      firebaseAi: { ...ai, getGenerativeModel: () => ({ async countTokens() { requests++; return { totalTokens: 42 }; } }) },
      createAi: () => ({}),
      ...(scenario === 'no port' ? {} : { async authorizeServerDispatch({ capability: requested }) {
        authorizations++;
        await Promise.resolve();
        if (scenario === 'expires after await') now = requested.expiresAtMs;
        return scenario !== 'denied';
      } }),
    });
    try {
      const result = await session.execute({ effect, capability }, sender);
      assert.equal(requests, scenario === 'authorized' ? 1 : 0);
      assert.equal(authorizations, scenario === 'no port' ? 0 : 1);
      if (scenario === 'no port') assert.deepEqual(result, { status: 'rejected', reason: 'authority_required' });
    } finally {
      session.dispose();
      store.close();
    }
  });
}

test('standalone public-key vector matches the browser wire verifier', async () => {
  const vector = JSON.parse(readFileSync(new URL('../../../server/authority/tests/capability-vectors.json', import.meta.url), 'utf8'));
  assert.equal(vector.algorithm, 'ES256');
  const spki = Buffer.from(vector.publicKeySpki, 'base64url');
  const publicKey = await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const keyring = new Map([[vector.capability.keyId, publicKey]]);
  for (const entry of vector.verificationCases) {
    assert.equal(await verifyServerCapability(vector.capability, keyring, entry.subject, entry.nowMs), entry.expected, entry.name);
  }
});
