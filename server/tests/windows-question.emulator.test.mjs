import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';
import { createAuthority, workspacePaths } from '../src/authority.mjs';
import { createDemoFirebasePorts } from '../src/auth.mjs';
import { proofBytes } from '../src/device-proof.mjs';
import { createDemoAuthorityService } from '../src/main.mjs';
import { base64, digest, encryptedSample, enrollMailbox, p256, policy, signatureAlgorithm } from './mailbox-fixture.mjs';

const projectId = process.env.GCLOUD_PROJECT;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);
const verifierPath = '/v0/windows-question-verification';
const explainPolicy = { ...policy, id: 'windows-relay-explain', digest: digest('windows explain'), task: 'explain' };

const canonical = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
const deny = (response) => assert.deepEqual({ status: response.status, error: response.error }, { status: 403, error: 'authority_denied' });

async function withQuestionService(work, { trusted = true } = {}) {
  const start = Date.now();
  let now = start, observerCalls = 0, onObservation;
  const trustLedger = new Map();
  const allowedScopes = new Set();
  const signer = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
  const keyId = randomUUID();
  const options = {
    projectId, policies: [policy, explainPolicy], clock: () => now, verifyAppCheck: (value) => value === 'synthetic-app-check',
    relay: { signer: { keyId, privateKey: signer.privateKey }, keys: new Map([[keyId, signer.publicKey]]),
      verifyConfirmation: ({ confirmation, fingerprint }) => confirmation === fingerprint },
    ...(trusted ? { questionVerification: {
      approveScope: (entry) => allowedScopes.has(entry.scopeDigest),
      async readObservation({ effectSha256 }) {
        observerCalls++;
        await onObservation?.();
        return trustLedger.get(effectSha256);
      },
    } } : {}),
  };
  const services = [];
  const app = initializeApp({ projectId, apiKey: 'demo-only' }, randomUUID());
  let metadataPorts;
  try {
    for (let index = 0; index < 2; index++) services.push(await createDemoAuthorityService(options));
    const origins = await Promise.all(services.map((service) => service.listen()));
    const auth = getAuth(app);
    connectAuthEmulator(auth, 'http://' + process.env.FIREBASE_AUTH_EMULATOR_HOST, { disableWarnings: true });
    const { user } = await createUserWithEmailAndPassword(auth, randomUUID() + '@example.test', 'SyntheticOnly-12345');
    const token = await user.getIdToken();
    async function post(path, body, proof, server = 0) {
      const response = await fetch(origins[server] + path, {
        method: 'POST', body, headers: { 'content-type': 'application/json',
          authorization: 'Bearer ' + token, 'x-firebase-appcheck': 'synthetic-app-check',
          ...(proof ? { 'x-memoed-requester-proof': proof } : {}) },
      });
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return { status: response.status, ...await response.json() };
    }
    async function sign(command, actor, server = 0, explicitRequest = actor?.role === 'requester') {
      const body = JSON.stringify(command);
      if (!actor) return { body };
      const { workspaceId, role, sessionId } = actor;
      const challenge = await post('/v0/authority', JSON.stringify({ operation: 'issue_device_challenge', workspaceId, role, sessionId }), null, server);
      assert.equal(challenge.status, 200);
      const claim = { ...challenge.result, ownerId: user.uid, workspaceId, role, sessionId, bodySha256: digest(body), explicitRequest };
      const signature = base64(await crypto.subtle.sign(signatureAlgorithm, actor.key, proofBytes(claim)));
      return { body, proof: base64(JSON.stringify({ ...claim, signature })) };
    }
    async function call(command, actor) {
      const { body, proof } = await sign(command, actor);
      const result = await post('/v0/authority', body, proof);
      if (result.status !== 200) throw Object.assign(new Error(result.error), { status: result.status });
      return result.result;
    }
    async function verify(command, actor, server = 0) {
      const { body, proof } = await sign(command, actor, server);
      return post(verifierPath, body, proof, server);
    }
    const primary = await enrollMailbox(call);
    async function metadataStore() {
      metadataPorts ??= await createDemoFirebasePorts({ projectId, verifyDevice: () => null, verifyAppCheck: () => false });
      return metadataPorts.store;
    }
    async function recordSource(source, deleted = false) {
      const authority = createAuthority({ store: await metadataStore(), policies: options.policies });
      return authority.recordSource({ ownerId: user.uid, requesterId: primary.request.requesterId, workspaceId: primary.request.workspaceId },
        { workspaceId: primary.request.workspaceId, source, expectedRowRevision: source.rowRevision - 1, deleted });
    }
    async function settledReservation(capability) {
      const key = workspacePaths(user.uid, capability.workspaceId);
      return (await metadataStore()).runTransaction((tx) => tx.get(key('reservations', [capability.runId, capability.reservationId])));
    }

    function ready(pair = primary) {
      const runId = randomUUID();
      return { operation: 'question_scope_ready', workspaceId: pair.request.workspaceId, runId, scopeDigest: digest(runId),
        sourceVersions: [], deadlineMs: now + 90_000 };
    }
    async function open(pair = primary, sourceVersions = []) {
      const command = { ...ready(pair), sourceVersions };
      allowedScopes.add(command.scopeDigest);
      assert.deepEqual(await verify(command, pair.request), { status: 200, result: { verified: true, runId: command.runId, scopeDigest: command.scopeDigest } });
      const { runId, scopeDigest, deadlineMs } = command;
      const scope = await pair.invoke({ operation: 'register_scope', scopeId: runId, scopeDigest, sourceRevision: 1, sourceVersions,
        cloudAi: true, sync: false, share: false, policyIds: [policy.id, explainPolicy.id] });
      const lease = await pair.invoke({ operation: 'acquire_lease', scopeId: runId, runId, requestKey: runId, goalId: runId,
        deadlineMs, workflow: 'text_goal' });
      const binding = (effectId, stepIndex = 0) => ({
        workspaceId: pair.request.workspaceId, scopeId: runId, requestKey: runId, requesterId: pair.request.requesterId, runId, effectId, stepIndex,
        leaseGeneration: lease.generation, scopeDigest, epoch: scope.epoch, sourceRevision: scope.sourceRevision, serverSequence: scope.serverSequence,
        payloadSha256: digest(runId + '-input-' + stepIndex), policyDigest: stepIndex === 0 ? policy.digest : explainPolicy.digest, deadlineMs,
      });
      async function issueMeasurement(stepIndex = 0) {
        const effectId = runId + ':' + (2 + stepIndex * 6);
        const claim = { operation: 'claim_measurement', policyId: stepIndex === 0 ? policy.id : explainPolicy.id,
          idempotencyKey: effectId, effectSha256: digest(effectId), binding: binding(effectId, stepIndex), sourceVersions };
        return { claim, ...(await pair.invoke({ operation: 'issue_capability', claim })) };
      }
      async function reserve(stepIndex = 0) {
        const id = runId + ':' + (3 + stepIndex * 6);
        return pair.invoke({ operation: 'reserve', idempotencyKey: id, coreReservationId: id, attempts: 1, cloudAttempts: 1,
          permitExpiresAtMs: now + 30_000, policyId: stepIndex === 0 ? policy.id : explainPolicy.id,
          sourceVersions, binding: binding(id, stepIndex) });
      }
      async function issueInvocation(permit, stepIndex = 0) {
        const effectId = runId + ':' + (4 + stepIndex * 6);
        const claim = { operation: 'claim_dispatch', idempotencyKey: effectId, scopeId: runId, runId, effectId,
          reservationId: permit.reservationId, receiptId: permit.receiptId, effectSha256: digest(effectId),
          payloadSha256: permit.binding.payloadSha256, policyDigest: permit.binding.policyDigest };
        return { claim, ...(await pair.invoke({ operation: 'issue_capability', claim })) };
      }
      async function transfer({ capability }) {
        const nonce = capability.nonce;
        const { envelope } = await encryptedSample('synthetic-only');
        assert.equal((await pair.invoke({ operation: 'mailbox_post', capability, envelope })).state, 'queued');
        const admitted = await pair.invoke({ operation: 'mailbox_admit', nonce }, pair.companion);
        assert.equal(admitted.dispatch, true);
        assert.deepEqual(await pair.invoke({ operation: 'mailbox_admit', nonce }, pair.companion), { dispatch: false });
        assert.equal((await pair.invoke({ operation: 'mailbox_return', nonce, envelope }, pair.companion)).state, 'ready');
        assert.equal((await pair.invoke({ operation: 'mailbox_accept', nonce })).state, 'accepted');
        return admitted.observedAtMs;
      }
      function outcome({ capability, claim }) {
        return { operation: capability.kind === 'measure_input' ? 'question_verify_measurement' : 'question_verify_invocation',
          workspaceId: pair.request.workspaceId, runId, scopeDigest, effectId: capability.effectId, effectSha256: capability.effectSha256,
          receiptSha256: digest('synthetic independent ledger receipt ' + capability.effectId), claim };
      }
      function observed({ capability }, request, admittedAtMs, evidenceId = randomUUID()) {
        const { kind, ownerId, workspaceId, requesterId, requesterSessionId, companionSessionId, effectId, effectSha256, nonce,
          reservationId, authorizationId } = capability;
        const material = { kind, ownerId, workspaceId, requesterId, requesterSessionId, generation: 1, companionSessionId,
          runId, scopeDigest, effectId, effectSha256, receiptSha256: request.receiptSha256, nonce, reservationId, authorizationId,
          admittedAtMs, acceptedAtMs: now, deadlineMs: capability.expiresAtMs };
        trustLedger.set(effectSha256, { evidenceId, bindingSha256: digest(JSON.stringify(canonical(material))), observedAtMs: now, kind,
          ...(kind === 'invoke_sdk' ? { observedCloud: 1 } : {}) });
      }
      return { command, issueMeasurement, reserve, issueInvocation, transfer, outcome, observed, invoke: pair.invoke };
    }
    await work({ primary, open, ready, verify, post, sign, call, recordSource, settledReservation, allowedScopes,
      observerCalls: () => observerCalls, time: (value) => { now = value; }, onRead: (hook) => { onObservation = hook; } });
  } finally {
    await Promise.all(services.map((service) => service.close()));
    await metadataPorts?.close();
    await deleteApp(app);
  }
}

test('product-shaped question completes two measured stages and restores an acknowledged receipt across demo services', async () => {
  await withQuestionService(async ({ open, verify, primary, settledReservation, observerCalls }) => {
    const scope = await open();
    for (let step = 0; step < 2; step++) {
      const measurement = await scope.issueMeasurement(step);
      const control = scope.outcome(measurement);
      deny(await verify(control, primary.request));
      assert.equal(observerCalls(), step * 3);
      const measuredAt = await scope.transfer(measurement);
      assert.deepEqual(await verify(control, primary.request), { status: 403, error: 'question_observation_unverified' });
      await assert.rejects(scope.reserve(step), { message: 'measurement_required' });
      scope.observed(measurement, control, measuredAt);
      const measured = await verify(control, primary.request);
      assert.equal(measured.status, 200);
      assert.deepEqual(await verify(control, primary.request, 1), measured);
      const invocation = await scope.issueInvocation(await scope.reserve(step), step);
      const returned = scope.outcome(invocation);
      const admitted = await scope.transfer(invocation);
      assert.equal((await settledReservation(invocation.capability)).status, 'claimed');
      scope.observed(invocation, returned, admitted);
      const consumption = await verify(returned, primary.request, 1);
      assert.equal(consumption.status, 200);
      assert.deepEqual(await verify(returned, primary.request), consumption);
      assert.equal((await verify({ ...returned, receiptSha256: digest('different') }, primary.request)).status, 409);
      const settled = await settledReservation(invocation.capability);
      assert.equal(settled.status, 'reconciled');
      assert.deepEqual(settled.outcome, { observedLocal: 0, observedCloud: 1, verifiedUnused: 0, verifiedUnusedCloud: 0 });
    }
    assert.equal(observerCalls(), 6);
  });
});

test('unsigned, foreign pair, other workspace, companion and client usage cannot self-approve', async () => {
  await withQuestionService(async ({ open, primary, verify, post, sign, call, observerCalls }) => {
    const scope = await open();
    const measurement = await scope.issueMeasurement();
    const command = scope.outcome(measurement);
    scope.observed(measurement, command, await scope.transfer(measurement));
    const foreign = await enrollMailbox(call, { workspaceId: primary.request.workspaceId, suffix: '-foreign' });
    const foreignCommand = { ...command, claim: { ...command.claim, binding: { ...command.claim.binding,
      requesterId: foreign.request.requesterId } } };
    deny(await verify(foreignCommand, foreign.request, 1));
    deny(await verify(command, primary.companion));
    const { body, proof } = await sign(command, primary.request, 0);
    deny(await post(verifierPath, body, null));
    deny(await post(verifierPath, JSON.stringify({ ...command, workspaceId: randomUUID() }), proof));
    assert.equal((await verify({ ...command, observedCloud: 1 }, primary.request)).status, 400);
    assert.equal((await verify({ ...command, claim: { ...command.claim, usage: 1 } }, primary.request)).status, 400);
    assert.equal(observerCalls(), 0);
    assert.equal((await verify(command, primary.request)).status, 200);
  });
});

test('unconfigured trusted verification and absent workspace approval fail closed', async () => {
  await withQuestionService(async ({ ready, verify, primary }) => {
    assert.deepEqual(await verify(ready(), primary.request), { status: 503, error: 'question_verifier_unavailable' });
  }, { trusted: false });
  await withQuestionService(async ({ ready, verify, primary }) => {
    deny(await verify(ready(), primary.request));
  });
});

test('revocation during independent observation prevents the authority update', async () => {
  await withQuestionService(async ({ open, verify, primary, onRead }) => {
    const scope = await open();
    const stage = await scope.issueMeasurement();
    const command = scope.outcome(stage);
    scope.observed(stage, command, await scope.transfer(stage));
    onRead(() => scope.invoke({ operation: 'revoke', scopeId: command.runId, idempotencyKey: 'revoke' }));
    deny(await verify(command, primary.request));
    assert.equal((await scope.invoke({ operation: 'snapshot', scopeId: command.runId, runId: command.runId })).deleted, true);
  });
});

test('verification after the exclusive deadline and pre-deadline observation cannot race into settlement', async () => {
  await withQuestionService(async ({ open, verify, primary, time, onRead, observerCalls }) => {
    const scope = await open();
    const stage = await scope.issueMeasurement();
    const command = scope.outcome(stage);
    scope.observed(stage, command, await scope.transfer(stage));
    onRead(() => time(stage.capability.expiresAtMs));
    assert.deepEqual(await verify(command, primary.request), { status: 409, error: 'expired' });
    assert.deepEqual(await verify(command, primary.request, 1), { status: 409, error: 'expired' });
    assert.equal(observerCalls(), 1);
  });
});

test('only a current trusted source version opens a scoped question and retirement stops verification', async () => {
  await withQuestionService(async ({ open, ready, verify, primary, recordSource, allowedScopes }) => {
    const version = { sourceId: randomUUID(), rowRevision: 1, contentRevision: 1, contentDigest: digest('synthetic excerpt'),
      tombstoneGeneration: 0, accessEpoch: 1 };
    const command = { ...ready(), sourceVersions: [version] };
    allowedScopes.add(command.scopeDigest);
    assert.deepEqual(await verify(command, primary.request), { status: 409, error: 'stale_authority' });
    await recordSource(version);
    const scope = await open(primary, [version]);
    const stage = await scope.issueMeasurement();
    const outcome = scope.outcome(stage);
    scope.observed(stage, outcome, await scope.transfer(stage));
    await recordSource({ ...version, rowRevision: 2, tombstoneGeneration: 1, accessEpoch: 2 }, true);
    deny(await verify(outcome, primary.request));
    assert.equal((await scope.invoke({ operation: 'snapshot', scopeId: scope.command.runId, runId: scope.command.runId })).deleted, true);
  });
});

test('one trusted evidence ID cannot settle a different run or pairing', async () => {
  await withQuestionService(async ({ open, verify, primary, call }) => {
    const other = await enrollMailbox(call, { workspaceId: primary.request.workspaceId, suffix: '-other' });
    const evidence = randomUUID();
    for (const [index, pair] of [primary, other].entries()) {
      const scope = await open(pair);
      const stage = await scope.issueMeasurement();
      const command = scope.outcome(stage);
      scope.observed(stage, command, await scope.transfer(stage), evidence);
      const result = await verify(command, pair.request, index);
      if (index === 0) assert.equal(result.status, 200);
      else assert.deepEqual(result, { status: 403, error: 'question_observation_unverified' });
    }
  });
});
