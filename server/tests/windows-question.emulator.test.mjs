import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
const planPolicy = { ...policy, id: 'plan-policy', windowsQuestion: true };
const explainPolicy = { ...planPolicy, id: 'explain-policy', digest: digest('windows explain'), task: 'explain' };
const policyIds = [planPolicy.id, explainPolicy.id];
const appApproval = process.env.MEMOED_WINDOWS_QUESTION_WIRE
  ? JSON.parse(readFileSync(process.env.MEMOED_WINDOWS_QUESTION_WIRE, 'utf8')) : undefined;

const canonical = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));
const deny = (response) => assert.deepEqual({ status: response.status, error: response.error }, { status: 403, error: 'authority_denied' });

async function withQuestionService(work, { trusted = true, legacy = false } = {}) {
  const start = Date.now();
  let now = start, observerCalls = 0, onObservation, onApproval;
  const trustLedger = new Map();
  const allowedScopes = new Set();
  const localSelections = new Map();
  const signer = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
  const keyId = randomUUID();
  const options = {
    projectId, policies: [planPolicy, explainPolicy], clock: () => now, verifyAppCheck: (value) => value === 'synthetic-app-check',
    relay: { signer: { keyId, privateKey: signer.privateKey }, keys: new Map([[keyId, signer.publicKey]]),
      verifyConfirmation: ({ confirmation, fingerprint }) => confirmation === fingerprint },
    ...(trusted ? { questionVerification: {
      async approveScope(entry) {
        if (!allowedScopes.has(entry.scopeDigest)) return null;
        const selection = entry.sourceVersions.length ? localSelections.get(entry.sourceVersions[0].sourceId) : null;
        await onApproval?.(entry);
        return { approved: true, selection };
      },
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
    if (legacy) services.push(await createDemoAuthorityService({ ...options,
      questionVerification: undefined, policies: options.policies.map((value) => ({ ...value, windowsQuestion: false })) }));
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
    async function call(command, actor, server = 0) {
      const { body, proof } = await sign(command, actor, server);
      const result = await post('/v0/authority', body, proof, server);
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
    function localSelection(version, kind, pair = primary, overrides = {}) {
      const { requesterId, workspaceId, sessionId } = pair.request;
      localSelections.set(version.sourceId, { ownerId: user.uid, workspaceId, requesterId, requesterSessionId: sessionId,
        generation: 1, version, kind, status: 'active', ...overrides });
    }
    function readMetadata(collection, id) {
      return metadataStore().then((store) => store.runTransaction((tx) => tx.get(workspacePaths(user.uid, primary.request.workspaceId)(collection, id))));
    }
    async function readEvidence(id) {
      return (await metadataStore()).runTransaction((tx) => tx.get('windowsQuestionEvidence/' + digest(JSON.stringify(id))));
    }
    async function confirmLegacyMeasurement({ claim }) {
      const workspaceId = primary.request.workspaceId;
      const authority = createAuthority({ store: await metadataStore(), policies: options.policies, clock: () => now });
      return authority.confirmMeasurement({ ownerId: user.uid, requesterId: primary.request.requesterId, workspaceId },
        { ...claim, workspaceId, observedAtMs: now });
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
        sourceVersions: [], deadlineMs: now + 90_000, policyIds };
    }
    async function open(pair = primary, sourceVersions = [], { server = 0, command = { ...ready(pair), sourceVersions } } = {}) {
      const { runId, scopeDigest, deadlineMs } = command;
      if (server !== 2) {
        allowedScopes.add(scopeDigest);
        assert.deepEqual(await verify(command, pair.request, server), { status: 200, result: { verified: true, runId, scopeDigest } });
      }
      const invoke = (data, actor = pair.request, origin = server) => call({ workspaceId: pair.request.workspaceId, ...data }, actor, origin);
      const scope = await invoke({ operation: 'register_scope', scopeId: runId, scopeDigest, sourceRevision: 1, sourceVersions,
        cloudAi: true, sync: false, share: false, policyIds });
      const lease = await invoke({ operation: 'acquire_lease', scopeId: runId, runId, requestKey: runId, goalId: runId,
        deadlineMs, workflow: 'text_goal' });
      const binding = (effectId, stepIndex = 0) => ({
        workspaceId: pair.request.workspaceId, scopeId: runId, requestKey: runId, requesterId: pair.request.requesterId, runId, effectId, stepIndex,
        leaseGeneration: lease.generation, scopeDigest, epoch: scope.epoch, sourceRevision: scope.sourceRevision, serverSequence: scope.serverSequence,
        payloadSha256: digest(runId + '-input-' + stepIndex), policyDigest: stepIndex === 0 ? policy.digest : explainPolicy.digest, deadlineMs,
      });
      async function issueMeasurement(stepIndex = 0) {
        const effectId = runId + ':' + (2 + stepIndex * 6);
        const claim = { operation: 'claim_measurement', policyId: stepIndex === 0 ? planPolicy.id : explainPolicy.id,
          idempotencyKey: effectId, effectSha256: digest(effectId), binding: binding(effectId, stepIndex), sourceVersions };
        return { claim, ...(await invoke({ operation: 'issue_capability', claim })) };
      }
      async function reserve(stepIndex = 0, serverIndex = server) {
        const id = runId + ':' + (3 + stepIndex * 6);
        return invoke({ operation: 'reserve', idempotencyKey: id, coreReservationId: id, attempts: 1, cloudAttempts: 1,
          permitExpiresAtMs: now + 30_000, policyId: stepIndex === 0 ? planPolicy.id : explainPolicy.id,
          sourceVersions, binding: binding(id, stepIndex) }, pair.request, serverIndex);
      }
      async function issueInvocation(permit, stepIndex = 0) {
        const effectId = runId + ':' + (4 + stepIndex * 6);
        const claim = { operation: 'claim_dispatch', idempotencyKey: effectId, scopeId: runId, runId, effectId,
          reservationId: permit.reservationId, receiptId: permit.receiptId, effectSha256: digest(effectId),
          payloadSha256: permit.binding.payloadSha256, policyDigest: permit.binding.policyDigest };
        return { claim, ...(await invoke({ operation: 'issue_capability', claim })) };
      }
      async function transfer({ capability }, onAdmitted) {
        const nonce = capability.nonce;
        const { envelope } = await encryptedSample('synthetic-only');
        const queued = await invoke({ operation: 'mailbox_post', capability, envelope });
        assert.equal(queued.state, 'queued');
        const admitted = await pair.invoke({ operation: 'mailbox_admit', nonce }, pair.companion);
        assert.equal(admitted.dispatch, true);
        assert.deepEqual(await pair.invoke({ operation: 'mailbox_admit', nonce }, pair.companion), { dispatch: false });
        await onAdmitted?.(queued, admitted);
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
          admittedAtMs, acceptedAtMs: now, deadlineMs: kind === 'measure_input' ? capability.expiresAtMs : deadlineMs };
        trustLedger.set(effectSha256, { evidenceId, bindingSha256: digest(JSON.stringify(canonical(material))), observedAtMs: now, kind,
          ...(kind === 'invoke_sdk' ? { observedCloud: 1 } : {}) });
        return evidenceId;
      }
      return { command, issueMeasurement, reserve, issueInvocation, transfer, outcome, observed, invoke };
    }
    await work({ primary, open, ready, verify, post, sign, call, recordSource, localSelection, readMetadata, readEvidence,
      confirmLegacyMeasurement, settledReservation, allowedScopes, observerCalls: () => observerCalls,
      now: () => now, time: (value) => { now = value; }, onRead: (hook) => { onObservation = hook; }, onApprove: (hook) => { onApproval = hook; } });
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

test('a first owned note or web selection completes on the product wire without a canonical source or Sync', async () => {
  await withQuestionService(async ({ open, ready, verify, primary, localSelection, readMetadata, recordSource, allowedScopes }) => {
    for (const kind of ['note', 'web']) {
      const source = { sourceId: randomUUID(), rowRevision: 1, contentRevision: 1, contentDigest: digest('synthetic ' + kind),
        tombstoneGeneration: 0, accessEpoch: 1 };
      const version = kind === 'note' && appApproval ? appApproval.sourceVersions[0] : source;
      const wire = ready();
      const command = appApproval
        ? { ...appApproval, workspaceId: wire.workspaceId, runId: wire.runId, scopeDigest: wire.scopeDigest,
          deadlineMs: wire.deadlineMs, sourceVersions: [version] }
        : { ...wire, sourceVersions: [version] };
      allowedScopes.add(command.scopeDigest);
      deny(await verify(command, primary.request)); // a signed selection is not evidence of its origin
      localSelection(version, kind, primary, { ownerId: 'other-owner' });
      deny(await verify(command, primary.request));
      localSelection(version, kind, primary, { status: 'deleted' });
      deny(await verify(command, primary.request));
      localSelection({ ...version, rowRevision: 2 }, kind);
      assert.deepEqual(await verify(command, primary.request), { status: 409, error: 'stale_authority' });
      localSelection(version, kind);
      assert.equal(await readMetadata('sources', version.sourceId), null);
      assert.equal(await readMetadata('windowsQuestionSources', version.sourceId), null);
      const scope = await open(primary, [version], { command });
      assert.deepEqual((await readMetadata('windowsQuestionSources', version.sourceId)).version, version);
      assert.equal(await readMetadata('sources', version.sourceId), null);
      const stage = await scope.issueMeasurement();
      const outcome = scope.outcome(stage);
      scope.observed(stage, outcome, await scope.transfer(stage));
      assert.equal((await verify(outcome, primary.request)).status, 200);
      const invocation = await scope.issueInvocation(await scope.reserve());
      const returned = scope.outcome(invocation);
      scope.observed(invocation, returned, await scope.transfer(invocation));
      assert.equal((await verify(returned, primary.request)).status, 200);
      await recordSource({ ...version, tombstoneGeneration: 1, accessEpoch: 2 }, true);
      deny(await verify(returned, primary.request));
      assert.equal((await scope.invoke({ operation: 'snapshot', scopeId: command.runId, runId: command.runId })).deleted, true);
    }
  });
});

test('a newer independently selected version wins a concurrent approval and fences the older run', async () => {
  await withQuestionService(async ({ open, ready, verify, primary, localSelection, readMetadata, allowedScopes, onApprove }) => {
    const version = { sourceId: randomUUID(), rowRevision: 1, contentRevision: 1, contentDigest: digest('synthetic excerpt'),
      tombstoneGeneration: 0, accessEpoch: 1 };
    const middle = { ...version, rowRevision: 2, contentRevision: 2, contentDigest: digest('edited') };
    const latest = { ...middle, rowRevision: 3, contentRevision: 3, contentDigest: digest('latest edit') };
    localSelection(version, 'note');
    const old = await open(primary, [version]);
    localSelection(middle, 'note');
    const losing = { ...ready(), sourceVersions: [middle] };
    const winning = { ...ready(), sourceVersions: [latest] };
    allowedScopes.add(losing.scopeDigest);
    allowedScopes.add(winning.scopeDigest);
    onApprove(async (entry) => {
      if (entry.runId !== losing.runId) return;
      localSelection(latest, 'note');
      assert.equal((await verify(winning, primary.request, 1)).status, 200);
    });
    assert.deepEqual(await verify(losing, primary.request), { status: 409, error: 'stale_authority' });
    assert.equal(await readMetadata('windowsQuestionScopes', losing.runId), null);
    const { runId } = old.command;
    assert.equal((await old.invoke({ operation: 'snapshot', scopeId: runId, runId })).deleted, true);
    await assert.rejects(old.issueMeasurement(), { message: 'stale_authority' });
  });
});

const correctionRevoke = (scopeId) => ({ operation: 'revoke', scopeId, idempotencyKey: 'correct:' + scopeId, windowsQuestion: true });
const selectionVersion = (tag) => ({ sourceId: randomUUID(), rowRevision: 1, contentRevision: 1, contentDigest: digest(tag),
  tombstoneGeneration: 0, accessEpoch: 1 });

test('a normal correction withdrawal deletes the matching queued slot and prevents new provider admission', async () => {
  await withQuestionService(async ({ open, primary, call, localSelection, readMetadata }) => {
    const unrelated = selectionVersion('independent note');
    localSelection(unrelated, 'note');
    const other = await open(primary, [unrelated]);
    const version = selectionVersion('note to correct');
    localSelection(version, 'note');
    const scope = await open(primary, [version]);
    const { runId } = scope.command;
    const { capability } = await scope.issueMeasurement();
    const { nonce, companionSessionId } = capability;
    const { envelope } = await encryptedSample('synthetic corrected note request');
    assert.equal((await primary.invoke({ operation: 'mailbox_post', capability, envelope })).state, 'queued');
    assert.ok(await readMetadata('relayMailbox', companionSessionId));

    const foreign = await enrollMailbox(call, { workspaceId: primary.request.workspaceId, suffix: '-correction' });
    await assert.rejects(foreign.invoke(correctionRevoke(runId)), { message: 'authority_denied' });
    const withdrawn = { revoked: true, admission: 'none' };
    assert.deepEqual(await primary.invoke(correctionRevoke(runId)), withdrawn);
    assert.deepEqual(await primary.invoke(correctionRevoke(runId)), withdrawn);
    assert.equal(await readMetadata('relayMailbox', companionSessionId), null);
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_peek' }, primary.companion), { state: 'closed' });
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_admit', nonce }, primary.companion), { dispatch: false });
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_post', capability, envelope }), { state: 'closed' });
    assert.equal((await readMetadata('relayNonces', nonce)).usedAtMs, null);
    assert.equal((await readMetadata('runs', runId)).charged, 0);
    assert.deepEqual((await readMetadata('windowsQuestionSources', version.sourceId)).version, version);
    assert.deepEqual((await readMetadata('windowsQuestionSources', unrelated.sourceId)).version, unrelated);
    const otherRun = other.command.runId;
    assert.equal((await other.invoke({ operation: 'snapshot', scopeId: otherRun, runId: otherRun })).deleted, false);
  });
});

test('a correction after admission reports the admitted call and withholds its late return and settlement', async () => {
  await withQuestionService(async ({ open, verify, primary, localSelection, readMetadata, settledReservation, observerCalls }) => {
    const version = selectionVersion('selected source');
    localSelection(version, 'web');
    const scope = await open(primary, [version]);
    const measurement = await scope.issueMeasurement();
    const measured = scope.outcome(measurement);
    scope.observed(measurement, measured, await scope.transfer(measurement));
    assert.equal((await verify(measured, primary.request)).status, 200);
    const invocation = await scope.issueInvocation(await scope.reserve());
    const { capability } = invocation;
    const { nonce, companionSessionId, runId } = capability;
    const { envelope } = await encryptedSample('synthetic');
    assert.equal((await primary.invoke({ operation: 'mailbox_post', capability, envelope })).state, 'queued');
    const admitted = await primary.invoke({ operation: 'mailbox_admit', nonce }, primary.companion);
    assert.equal(admitted.dispatch, true);
    assert.deepEqual(await primary.invoke(correctionRevoke(runId)), { revoked: true, admission: 'admitted' });
    assert.equal(await readMetadata('relayMailbox', companionSessionId), null);
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_return', nonce, envelope }, primary.companion), { state: 'closed' });
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_accept', nonce }), { state: 'closed' });
    deny(await verify(scope.outcome(invocation), primary.request));
    assert.equal((await settledReservation(capability)).status, 'claimed');
    assert.equal(observerCalls(), 1);
  });
});

test('a correction fences an independent source approval in flight and a grant waiting for scope registration', async () => {
  await withQuestionService(async ({ ready, verify, primary, localSelection, readMetadata, allowedScopes, onApprove }) => {
    const version = selectionVersion('local correction race');
    localSelection(version, 'note');
    const command = { ...ready(), sourceVersions: [version] };
    allowedScopes.add(command.scopeDigest);
    const revoke = (id) => primary.invoke(correctionRevoke(id));
    const withdrawn = { revoked: true, admission: 'none' };
    onApprove(async (entry) => {
      if (entry.runId === command.runId) assert.deepEqual(await revoke(entry.runId), withdrawn);
    });
    deny(await verify(command, primary.request, 1));
    deny(await verify(command, primary.request));
    assert.equal(await readMetadata('windowsQuestionScopes', command.runId), null);
    assert.equal(await readMetadata('windowsQuestionSources', version.sourceId), null);

    const approved = { ...ready(), sourceVersions: [version] };
    allowedScopes.add(approved.scopeDigest);
    assert.equal((await verify(approved, primary.request)).status, 200);
    assert.deepEqual(await revoke(approved.runId), withdrawn);
    await assert.rejects(primary.invoke({ operation: 'register_scope', scopeId: approved.runId, scopeDigest: approved.scopeDigest,
      sourceRevision: 1, sourceVersions: [version], cloudAi: true, sync: false, share: false, policyIds }), { message: 'authority_denied' });
    assert.equal(await readMetadata('scopes', approved.runId), null);
  });
});

test('question control retention uses server time and rejects client deadlines beyond the supported window', async () => {
  await withQuestionService(async ({ ready, verify, primary, localSelection, readMetadata, allowedScopes, now, time }) => {
    const version = selectionVersion('retention');
    localSelection(version, 'note');
    const start = now();
    const approve = (deadlineMs) => {
      const command = { ...ready(), sourceVersions: [version], deadlineMs };
      allowedScopes.add(command.scopeDigest);
      return command;
    };
    const tooLong = approve(start + 95_001);
    assert.deepEqual(await verify(tooLong, primary.request), { status: 409, error: 'expired' });
    assert.equal(await readMetadata('windowsQuestionSources', version.sourceId), null);
    assert.equal(await readMetadata('windowsQuestionScopes', tooLong.runId), null);
    const longest = approve(start + 95_000);
    assert.equal((await verify(longest, primary.request)).status, 200);
    const day = 86_400_000;
    const expiry = async () => (await readMetadata('windowsQuestionSources', version.sourceId)).deleteAfterMs;
    assert.equal(await expiry(), start + day);
    assert.equal((await readMetadata('windowsQuestionScopes', longest.runId)).deleteAfterMs, start + day);
    time(start + 100);
    assert.equal((await verify(longest, primary.request)).status, 200);
    assert.equal(await expiry(), start + day);
    const short = approve(start + 1_000);
    assert.equal((await verify(short, primary.request)).status, 200);
    assert.equal(await expiry(), start + 100 + day);
  });
});

test('the protected plan and explain policies deny missing or refused grants before budget or forwarding', async () => {
  await withQuestionService(async ({ open, ready, verify, primary, readMetadata, confirmLegacyMeasurement, observerCalls }) => {
    const command = ready();
    const { runId, scopeDigest, deadlineMs } = command;
    const scope = { operation: 'register_scope', scopeId: runId, scopeDigest, sourceRevision: 1, sourceVersions: [],
      cloudAi: true, sync: false, share: false, policyIds };
    for (const attemptedApproval of [false, true]) {
      if (attemptedApproval) deny(await verify(command, primary.request));
      await assert.rejects(primary.invoke(scope), { message: 'authority_denied' });
      assert.equal(await readMetadata('scopes', runId), null);
      assert.equal(await readMetadata('runs', runId), null);
    }

    const old = await open(primary, [], { server: 2, command });
    await assert.rejects(primary.invoke({ operation: 'acquire_lease', scopeId: runId, runId, requestKey: runId,
      goalId: runId, deadlineMs, workflow: 'text_goal' }), { message: 'authority_denied' });
    const measurement = await old.issueMeasurement();
    const { envelope } = await encryptedSample('synthetic legacy sealed request');
    await assert.rejects(primary.invoke({ operation: 'issue_capability', claim: measurement.claim }), { message: 'authority_denied' });
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_post', capability: measurement.capability, envelope }), { state: 'closed' });
    assert.equal((await old.invoke({ operation: 'mailbox_post', capability: measurement.capability, envelope })).state, 'queued');
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_peek' }, primary.companion), { state: 'closed' });
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_admit', nonce: measurement.capability.nonce }, primary.companion), { dispatch: false });
    await confirmLegacyMeasurement(measurement);
    await assert.rejects(old.reserve(0, 0), { message: 'authority_denied' });
    assert.equal((await readMetadata('runs', runId)).charged, 0);
    assert.equal((await readMetadata('runs', runId)).cloudCharged, 0);
    const permit = await old.reserve(); // state left by the older generic server
    const invocation = await old.issueInvocation(permit);
    await assert.rejects(primary.invoke({ operation: 'issue_capability', claim: invocation.claim }), { message: 'authority_denied' });
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_post', capability: invocation.capability, envelope }), { state: 'closed' });
    assert.deepEqual(await primary.invoke({ operation: 'consume_capability', capability: invocation.capability }, primary.companion), { dispatch: false });
    assert.equal((await readMetadata('runs', runId)).charged, 1);
    assert.equal((await readMetadata('runs', runId)).cloudCharged, 1);
    assert.equal((await readMetadata('relayNonces', invocation.capability.nonce)).usedAtMs, null);
    assert.equal(observerCalls(), 0);
  }, { legacy: true });
});

test('an admitted invocation settles once after dispatch expiry and before the mailbox result expiry', async () => {
  await withQuestionService(async ({ open, verify, primary, time, call, readMetadata, readEvidence, observerCalls }) => {
    const scope = await open();
    const measurement = await scope.issueMeasurement();
    const measured = scope.outcome(measurement);
    scope.observed(measurement, measured, await scope.transfer(measurement));
    assert.equal((await verify(measured, primary.request)).status, 200);
    const invocation = await scope.issueInvocation(await scope.reserve());
    const { capability } = invocation;
    assert.deepEqual(await primary.invoke({ operation: 'consume_capability', capability }, primary.companion), { dispatch: false });
    const returned = scope.outcome(invocation);
    const admittedAt = await scope.transfer(invocation, (queued) => {
      assert.ok(queued.expiresAtMs > capability.expiresAtMs);
      time(capability.expiresAtMs + 1);
    });
    const evidenceId = scope.observed(invocation, returned, admittedAt);
    const foreign = await enrollMailbox(call, { workspaceId: primary.request.workspaceId, suffix: '-late' });
    deny(await verify(returned, foreign.request));
    const checked = await verify(returned, primary.request);
    assert.equal(checked.status, 200);
    assert.deepEqual(await verify(returned, primary.request, 1), checked);
    assert.equal(observerCalls(), 2); // one measurement and one invocation
    assert.deepEqual(await primary.invoke({ operation: 'mailbox_accept', nonce: capability.nonce }), { state: 'closed' });
    assert.equal((await verify({ ...returned, receiptSha256: digest('replayed with another result') }, primary.request)).status, 409);
    const { runId, effectId } = capability;
    const run = await readMetadata('runs', runId);
    assert.equal(run.charged, 1);
    assert.equal(run.cloudCharged, 1);
    const effect = await readMetadata('windowsQuestionEffects', [runId, effectId]);
    assert.equal(effect.deleteAfterMs, capability.issuedAtMs + 86_400_000);
    assert.equal((await readEvidence(evidenceId)).deleteAfterMs, capability.expiresAtMs + 1 + 86_400_000);
    time(scope.command.deadlineMs);
    assert.deepEqual(await verify(returned, primary.request), { status: 409, error: 'expired' });
    assert.equal(observerCalls(), 2);
  });
});

test('an unadmitted invocation cannot dispatch at permit expiry and an unreturned invocation closes at result expiry', async () => {
  await withQuestionService(async ({ open, verify, primary, time, settledReservation }) => {
    for (const admitted of [false, true]) {
      const scope = await open();
      const stage = await scope.issueMeasurement();
      const control = scope.outcome(stage);
      scope.observed(stage, control, await scope.transfer(stage));
      assert.equal((await verify(control, primary.request)).status, 200);
      const invocation = await scope.issueInvocation(await scope.reserve());
      const { capability } = invocation;
      const { nonce } = capability;
      const { envelope } = await encryptedSample('synthetic');
      const queued = await primary.invoke({ operation: 'mailbox_post', capability, envelope });
      assert.equal(queued.state, 'queued');
      const admit = () => primary.invoke({ operation: 'mailbox_admit', nonce }, primary.companion);
      if (admitted) {
        assert.equal((await admit()).dispatch, true);
        time(queued.expiresAtMs);
        assert.deepEqual(await primary.invoke({ operation: 'mailbox_return', nonce, envelope }, primary.companion), { state: 'closed' });
      } else {
        time(capability.expiresAtMs);
        assert.deepEqual(await admit(), { dispatch: false });
      }
      assert.deepEqual(await primary.invoke({ operation: 'mailbox_accept', nonce }), { state: 'closed' });
      deny(await verify(scope.outcome(invocation), primary.request));
      assert.equal((await settledReservation(capability)).status, 'claimed');
    }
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
