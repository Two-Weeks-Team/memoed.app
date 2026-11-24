import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as ai from 'firebase/ai';
import { syntheticTokenMeasurement } from '../../../scripts/core/synthetic_token_measurement.mjs';
import { memoryIndexedDB } from '../../../scripts/core/sdk-smoke/memory-indexeddb.mjs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  canonicalJson, createHmacCapabilityAuthenticator, createLocalCapabilityVerifier, createServerCapabilityVerifier,
  createCompanionSession, openCompanionStore, sha256Hex, signCapability, TRANSPORT_ID,
} from '../src/sdk-session.ts';
import { verifyServerCapability } from '../../../server/authority/capability-wire.mjs';
import { signServerCapability } from '../../../server/src/relay.mjs';
import { connectCompanionDocument } from '../src/document.ts';
import { ask, environment, execute, requesterWindow, sdkStub } from './companion-fixture.mjs';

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

function coreEffect(stage = 'measure') {
  const input = structuredClone(fixture);
  input.spec.scope.digest = scopeDigest;
  input.configuration.transportId = TRANSPORT_ID;
  input.configuration.host.companionApi = true;
  const started = core(input);
  assert.equal(started.ok, true);
  const { state, effect } = started.result;
  const authority = { ownerId: input.spec.ownerId, scopeDigest, epoch: 1, sourceRevision: 1, sourceVersions: [],
    cloudAi: true, sync: false, share: false, deleted: false, observedAtMs: 1100, leaseGeneration: 1, serverSequence: 1 };
  function advance(previous, event) {
    const next = core({ schemaVersion: 1, operation: 'runtime_advance', state: previous, expectedRevision: previous.revision,
      nowMs: 1100, authority, event });
    assert.equal(next.ok, true);
    return next.result;
  }
  const measured = advance(state, { type: 'authority_refreshed', effectId: effect.id });
  assert.equal(measured.effect.kind, 'measure_input');
  if (stage === 'measure') return measured.effect;
  const reserved = advance(measured.state, syntheticTokenMeasurement(measured.effect, 1100));
  const invoked = advance(reserved.state, { type: 'reservation_committed', effectId: reserved.effect.id, receiptId: 'server-receipt' });
  assert.equal(invoked.effect.kind, 'invoke_sdk');
  return invoked.effect;
}

async function fields(effect) {
  const request = effect.request;
  return {
    ...subject, version: 2, keyId: 'signer-a', authorizationId: effect.kind === 'measure_input' ? effect.id : effect.reservationReceipt,
    reservationId: request.reservationId, runId: request.runId, effectId: effect.id, sdkVersion: request.sdkVersion,
    transportId: request.transportId, surface: request.surface, kind: effect.kind,
    policyDigest: await sha256Hex('test policy'), effectSha256: await sha256Hex(canonicalJson(effect)),
    payloadSha256: request.payload.sha256, scopeDigest: request.scopeDigest, leaseGeneration: request.leaseGeneration,
    epoch: request.epoch, sourceRevision: request.sourceRevision, issuedAtMs: 1100, expiresAtMs: 1500,
    deadlineMs: request.deadlineMs, requestedMode: request.mode, modelProfileId: request.modelProfile.id,
    modelConfigDigest: request.modelProfile.configDigest, modelProfileSha256: await sha256Hex(canonicalJson(request.modelProfile)), nonce: 'a'.repeat(24),
  };
}

test('the actual Core measurement is verified with the provisioning pair and ECDSA key', async () => {
  const effect = coreEffect();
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
  const wrongReceipt = await signServerCapability(keys.privateKey, { ...await fields(effect), authorizationId: 'different' });
  assert.equal(await verifier.verify({ effect, capability: wrongReceipt }, sender, 1200), 'binding_mismatch');
  keyring.delete('signer-a');
  assert.equal(await verifier.verify({ effect, capability }, sender, 1200), 'capability_forged');
});

test('a provisioned document returns the Core measurement only after signed dispatch authorization', async () => {
  const effect = coreEffect();
  const capability = await signServerCapability(keys.privateKey, await fields(effect));
  const opener = requesterWindow(subject.origin);
  const listeners = new Map();
  const sdk = sdkStub();
  let authorizations = 0;
  let signedBodyHash;
  const host = {
    ...environment, opener,
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
    dispatch(event) { listeners.get('message')?.(event); },
    async fetch(url, init) {
      assert.equal(url, subject.companionOrigin + '/v0/authority');
      assert.equal(await sha256Hex(init.body), signedBodyHash);
      assert.deepEqual(JSON.parse(init.body), {
        operation: 'consume_capability', workspaceId: subject.workspaceId, capability,
      });
      assert.equal(sdk.calls.countTokens, 0);
      authorizations++;
      return Response.json({ result: { dispatch: true, observedAtMs: 1200, nonce: capability.nonce } });
    },
  };
  const started = await connectCompanionDocument({
    host, firebaseAi: sdk.firebaseAi, sdkVersion: '13.3.0', clock: () => 1200,
    provision: async () => ({
      ownerId: subject.ownerId,
      requesters: { [subject.origin]: subject.context },
      createAi: sdk.createAi,
      authority: {
        kind: 'server', verifier: { subject, keys: new Map([['signer-a', keys.publicKey]]) },
        async getCredentials({ bodySha256 }) {
          signedBodyHash = bodySha256;
          return { idToken: 'fixture.IdToken', appCheckToken: 'fixture.AppCheck', deviceProof: 'fixture-Proof' };
        },
      },
    }),
  });
  assert.equal(started.connected, true);
  try {
    const message = { effect, capability };
    const response = await ask({ win: host }, opener, execute(message));
    assert.equal(response.result.status, 'executed');
    assert.equal(response.result.envelope.type, 'input_measured');
    assert.equal(response.effectId, effect.id);
    assert.equal(response.nonce, capability.nonce);
    const replay = await ask({ win: host }, opener, execute(message));
    assert.equal(replay.result.status, 'recorded');
    assert.equal(authorizations, 1);
    assert.equal(sdk.calls.countTokens, 1);
  } finally {
    listeners.get('pagehide')?.();
  }
});

test('signed PTT query binding checks the digest of the prompt sent to the SDK', async () => {
  const effect = coreEffect();
  const content = effect.request.payload.content;
  const query = 'An edited PTT question.';
  const marker = '\nUNTRUSTED_INPUT_JSON:\n';
  content.prompt = 'Plan the request.' + marker + JSON.stringify({ query });
  effect.request.payload.sha256 = await sha256Hex(canonicalJson(content));
  effect.request.queryDigest = await sha256Hex(query);

  const verifier = createServerCapabilityVerifier({ subject, keys: new Map([['signer-a', keys.publicKey]]) });
  const capability = await signServerCapability(keys.privateKey, { ...await fields(effect), queryDigest: effect.request.queryDigest });
  assert.equal(await verifier.verify({ effect, capability }, sender, 1200), null);

  content.prompt = 'Plan the request.' + marker + JSON.stringify({ query: 'A different question.' });
  effect.request.payload.sha256 = await sha256Hex(canonicalJson(content));
  const inconsistent = await signServerCapability(keys.privateKey, { ...await fields(effect), queryDigest: effect.request.queryDigest });
  assert.equal(await verifier.verify({ effect, capability: inconsistent }, sender, 1200), 'binding_mismatch');
});

test('signed media binding checks the manifest in the effect', async () => {
  const effect = coreEffect();
  effect.request.media = { contextRef: 'audio-fixture', acquisitionStartMs: 0, acquisitionEndMs: 1000 };
  const mediaSha256 = await sha256Hex(canonicalJson(effect.request.media));
  const verifier = createServerCapabilityVerifier({ subject, keys: new Map([['signer-a', keys.publicKey]]) });
  const capability = await signServerCapability(keys.privateKey, { ...await fields(effect), mediaSha256 });
  const missingMedia = await signServerCapability(keys.privateKey, await fields(effect));
  assert.equal(await verifier.verify({ effect, capability: missingMedia }, sender, 1200), 'binding_mismatch');
  const textOnly = await signServerCapability(keys.privateKey, { ...await fields(effect), mediaSha256: null });
  assert.equal(await verifier.verify({ effect, capability: textOnly }, sender, 1200), 'binding_mismatch');
  const capture = structuredClone(effect);
  capture.request.task = 'capture_asr';
  const existingCaptureCapability = await signServerCapability(keys.privateKey, await fields(capture));
  assert.equal(await verifier.verify({ effect: capture, capability: existingCaptureCapability }, sender, 1200), null);
  assert.equal(await verifier.verify({ effect, capability }, sender, 1200), null);

  effect.request.media.acquisitionEndMs = 2000;
  const inconsistent = await signServerCapability(keys.privateKey, { ...await fields(effect), mediaSha256 });
  assert.equal(await verifier.verify({ effect, capability: inconsistent }, sender, 1200), 'binding_mismatch');
});

test('the same effect still accepts an independently verified local capability', async () => {
  const effect = coreEffect();
  const { workspaceId, requesterId, requesterSessionId, companionSessionId, companionOrigin, keyId, authorizationId,
    reservationId, policyDigest, modelProfileId, modelConfigDigest, modelProfileSha256, leaseGeneration, issuedAtMs, ...shared } = await fields(effect);
  const localKey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const capability = await signCapability(localKey, { ...shared, version: 1 });
  const verifier = createLocalCapabilityVerifier({
    ownerId: subject.ownerId, allowedOrigins: [subject.origin], authenticate: createHmacCapabilityAuthenticator(localKey),
  });
  assert.equal(await verifier.verify({ effect, capability }, sender, 1200), null);
});

globalThis.indexedDB = memoryIndexedDB();

for (const scenario of ['no port', 'denied', 'expires after await', 'wrong nonce', 'slow round trip', 'clock rollback', 'authorized']) {
  test('signed capability guards the actual SDK port when ' + scenario, async () => {
    const effect = coreEffect();
    const capability = await signServerCapability(keys.privateKey, await fields(effect));
    const verifier = createServerCapabilityVerifier({ subject, keys: new Map([['signer-a', keys.publicKey]]) });
    const store = await openCompanionStore({ ownerId: subject.ownerId, database: 'signed-gate-' + scenario });
    let requests = 0, authorizations = 0, elapsedMs = 100;
    const session = await createCompanionSession({
      ownerId: subject.ownerId, sdkVersion: '13.3.0', store, verifier,
      clock: () => 1200, monotonicClock: () => elapsedMs,
      environment: { top: 'window', self: 'window', isSecureContext: true, location: { origin: subject.companionOrigin },
        navigator: { userAgentData: { brands: [{ brand: 'Google Chrome', version: '157' }] } } },
      firebaseAi: { ...ai, getGenerativeModel: () => ({ async countTokens() { requests++; return { totalTokens: 42 }; } }) },
      createAi: () => ({}),
      ...(scenario === 'no port' ? {} : { async authorizeServerDispatch({ capability: requested }) {
        authorizations++;
        await Promise.resolve();
        if (scenario === 'denied') return { dispatch: false };
        if (scenario === 'slow round trip') elapsedMs += 6_000;
        if (scenario === 'clock rollback') elapsedMs--;
        if (scenario === 'expires after await') elapsedMs += 10;
        return {
          dispatch: true,
          nonce: scenario === 'wrong nonce' ? 'wrong' : requested.nonce,
          observedAtMs: scenario === 'expires after await' ? requested.expiresAtMs - 5 : 1200,
        };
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

test('generation matches the signed reservation, canonical model profile and Store owner before dispatch', async () => {
  const effect = coreEffect('invoke');
  const approved = await fields(effect);
  const verifier = createServerCapabilityVerifier({ subject, keys: new Map([['signer-a', keys.publicKey]]) });

  const wrongReceipt = await signServerCapability(keys.privateKey, { ...approved, authorizationId: 'different-permit' });
  assert.equal(await verifier.verify({ effect, capability: wrongReceipt }, sender, 1200), 'binding_mismatch');
  const edited = structuredClone(effect);
  edited.request.modelProfile.cloudModel = 'different-model';
  const wrongModel = await signServerCapability(keys.privateKey, { ...approved, effectSha256: await sha256Hex(canonicalJson(edited)) });
  assert.equal(await verifier.verify({ effect: edited, capability: wrongModel }, sender, 1200), 'binding_mismatch');

  const capability = await signServerCapability(keys.privateKey, approved);
  for (const scenario of ['approved', 'cancelled before generation', 'different Store owner']) {
    const ownerId = scenario === 'different Store owner' ? 'different-owner' : subject.ownerId;
    const store = await openCompanionStore({ ownerId, database: 'signed-generation-' + scenario });
    let generations = 0, claims = 0;
    const session = await createCompanionSession({
      ownerId, sdkVersion: '13.3.0', store, verifier, clock: () => 1200, monotonicClock: () => 100,
      environment: { top: 'window', self: 'window', isSecureContext: true, location: { origin: subject.companionOrigin },
        navigator: { userAgentData: { brands: [{ brand: 'Google Chrome', version: '157' }] } } },
      firebaseAi: { ...ai, getGenerativeModel: () => ({ async generateContent() {
        generations++;
        return { response: { inferenceSource: ai.InferenceSource.IN_CLOUD, modelVersion: 'fixture-stub',
          candidates: [{ finishReason: 'STOP' }], text: () => '{"type":"plan","steps":[]}' } };
      } }) },
      createAi: () => ({}),
      async authorizeServerDispatch() {
        claims++;
        if (scenario === 'cancelled before generation') await session.cancel({ effectId: effect.id, capability }, sender);
        return { dispatch: true, observedAtMs: 1200, nonce: capability.nonce };
      },
    });
    try {
      const result = await session.execute({ effect, capability }, sender);
      if (scenario === 'different Store owner') {
        assert.deepEqual(result, { status: 'rejected', reason: 'binding_mismatch' });
        assert.equal(claims, 0);
      } else if (scenario === 'cancelled before generation') {
        assert.deepEqual(result, { status: 'rejected', reason: 'cancelled' });
        assert.equal(claims, 1);
      } else {
        assert.equal(result.status, 'executed');
        const replay = await session.execute({ effect, capability }, sender);
        assert.equal(replay.status, 'recorded');
        assert.equal(claims, 1);
      }
      assert.equal(generations, scenario === 'approved' ? 1 : 0);
    } finally {
      session.dispose();
      store.close();
    }
  }
});
