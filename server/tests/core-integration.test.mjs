import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { syntheticTokenMeasurement } from '../../scripts/core/synthetic_token_measurement.mjs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createMemoedRuntime } from '../../adapters/web/runtime.mjs';
import { createAuthority } from '../src/authority.mjs';
import { createFirestoreAuthorityStore } from '../src/firestore-store.mjs';
import { createAuthorityHttpServer } from '../src/main.mjs';

const projectId = process.env.GCLOUD_PROJECT;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);

const fixture = JSON.parse(readFileSync(new URL('../../fixtures/core/runtime-begin.json', import.meta.url), 'utf8'));
const cli = fileURLToPath(new URL('../../target/debug/' + (process.platform === 'win32' ? 'memoed-cli.exe' : 'memoed-cli'), import.meta.url));
const runCore = (request) => JSON.parse(execFileSync(cli, { input: JSON.stringify(request) }));
function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((name) => [name, ordered(value[name])]));
  }
  return value;
}
const sha256 = (value) => createHash('sha256').update(JSON.stringify(ordered(value))).digest('hex');
const scopeId = 'scope-a';
const runId = 'run-a';
const requestKey = 'request-a';
const scopeDigest = sha256('scope-control');
const policyDigest = sha256('fixture policy');
const policyId = 'text-plan-single';
const owner = { ownerId: 'owner-a', requesterId: 'device-a' };
const peer = { ownerId: 'owner-a', requesterId: 'device-b' };
const policies = [{ id: policyId, digest: policyDigest, attempts: 1, cloudAttempts: 1, workflow: 'text_goal', task: 'plan', countTokens: true }];

function journal() {
  let current;
  const claims = new Set();
  const events = new Map();
  return {
    async commit(expected, result) {
      if (expected !== (current?.state.revision ?? 0)) return false;
      current = structuredClone(result);
      return true;
    },
    async claim(id, revision) {
      if (current.state.revision !== revision || claims.has(id)) return false;
      claims.add(id);
      return true;
    },
    async recordOutcome(effect, event) { events.set(effect.id, structuredClone(event)); },
    async loadOutcome(id) { return events.get(id) ?? null; },
    async load() { return structuredClone(current); },
  };
}

async function withAuthority(run) {
  const workspaceId = randomUUID();
  const app = initializeApp({ projectId }, workspaceId);
  const db = getFirestore(app);
  let nowMs = 1000;
  const clock = () => nowMs;
  const authority = createAuthority({ store: createFirestoreAuthorityStore(db), policies, clock });
  const server = createAuthorityHttpServer({
    authority,
    authenticate({ proof }) {
      if (proof === 'fixture-peer') return peer;
      if (proof === 'fixture-owner') return owner;
      throw Object.assign(new Error(), { code: 'authentication_required' });
    },
  });
  try {
    const origin = await server.listen();
    const post = async (command, actor = owner) => {
      const response = await fetch(origin + '/v0/authority', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-memoed-requester-proof': actor === owner ? 'fixture-owner' : 'fixture-peer' },
        body: JSON.stringify({ workspaceId, ...command }),
      });
      const body = await response.json();
      if (!response.ok) throw Object.assign(new Error(body.error), { code: body.error, status: response.status });
      return body.result;
    };
    const scope = (id) => ({
      operation: 'register_scope', scopeId: id, scopeDigest, sourceRevision: 1, sourceVersions: [],
      cloudAi: true, sync: false, share: false, policyIds: [policyId],
    });
    const acquire = { operation: 'acquire_lease', scopeId, runId, requestKey, goalId: 'goal-a',
      deadlineMs: fixture.spec.deadlineMs, workflow: 'text_goal' };
    await post(scope(scopeId));
    const lease = await post(acquire);
    const snapshot = () => post({ operation: 'snapshot', scopeId, runId });
    const observed = await snapshot();
    const spec = {
      ...structuredClone(fixture.spec), runId, requestKey, ownerId: owner.ownerId,
      lease: { generation: lease.generation, expiresAtMs: lease.expiresAtMs },
      scope: { ...fixture.spec.scope, digest: scopeDigest, epoch: observed.epoch, serverSequence: observed.serverSequence },
    };
    const binding = (effect, payloadSha256, stepIndex) => ({
      workspaceId, scopeId, requestKey, requesterId: owner.requesterId, runId,
      effectId: effect.id, stepIndex, leaseGeneration: lease.generation, scopeDigest,
      epoch: observed.epoch, sourceRevision: observed.sourceRevision, serverSequence: observed.serverSequence,
      payloadSha256, policyDigest, deadlineMs: spec.deadlineMs,
    });
    await run({ workspaceId, authority, post, scope, acquire, snapshot, spec, binding, clock, setTime(time) { nowMs = time; } });
  } finally {
    await server.close();
    await db.terminate();
    await deleteApp(app);
  }
}

function prepareRuntime({ workspaceId, authority, post, snapshot, binding, clock }, {
  afterClaim = async () => {},
} = {}) {
    let permit, invokeClaim, release, logicalDispatch = 0;
    const kinds = [];
    const runtime = createMemoedRuntime({ core: runCore, journal: journal(), clock, ports: {
      authority: snapshot,
      async execute(effect, { signal }) {
        kinds.push(effect.kind);
        switch (effect.kind) {
          case 'refresh_authority':
            return { type: 'authority_refreshed', effectId: effect.id };
          case 'measure_input': {
            const { request } = effect;
            const evidence = { workspaceId, scopeId, binding: binding(effect, request.payload.sha256, request.stepIndex),
              effectSha256: sha256(effect) };
            const measure = { ...evidence, operation: 'claim_measurement', idempotencyKey: sha256(effect.id),
              policyId, sourceVersions: request.sourceVersions };
            await assert.rejects(post({ ...measure,
              binding: { ...measure.binding, serverSequence: measure.binding.serverSequence + 1 } }),
            { code: 'stale_authority' });
            const claim = await post(measure);
            assert.equal(claim.dispatch, true);
            await authority.confirmMeasurement(owner, { ...evidence, observedAtMs: clock() });
            return { type: 'input_measured', effectId: effect.id, measurements: [{
              method: 'firebase_cloud_count_tokens', payloadSha256: request.payload.sha256, mediaSha256: null,
              sdkVersion: request.sdkVersion, modelId: request.modelProfile.cloudModel,
              modelConfigDigest: request.modelProfile.configDigest, totalTokens: 50, startedAtMs: clock(),
              finishedAtMs: clock(), completeEnvelope: true, responseSha256: sha256('synthetic measurement'),
            }] };
          }
          case 'reserve_attempts':
            permit = await post({ operation: 'reserve', idempotencyKey: sha256(effect.id), coreReservationId: effect.id,
              attempts: effect.attempts, cloudAttempts: effect.cloudAttempts, permitExpiresAtMs: effect.permitExpiresAtMs,
              policyId, sourceVersions: effect.intent.sourceVersions,
              binding: binding(effect, effect.intent.payloadSha256, effect.intent.stepIndex) });
            return { type: 'reservation_committed', effectId: effect.id, receiptId: permit.receiptId };
          case 'invoke_sdk': {
            assert.equal(effect.request.reservationId, permit.reservationId);
            assert.equal(effect.reservationReceipt, permit.receiptId);
            invokeClaim = { operation: 'claim_dispatch', idempotencyKey: sha256(effect.id), scopeId, runId,
              reservationId: permit.reservationId, receiptId: permit.receiptId, effectId: effect.id,
              effectSha256: sha256(effect), payloadSha256: effect.request.payload.sha256, policyDigest };
            const claim = await post(invokeClaim);
            assert.equal(claim.dispatch, true);
            logicalDispatch++;
            await afterClaim({ signal });
            return { type: 'sdk_failed', effectId: effect.id, error: 'unknown', noDispatchVerified: false };
          }
          case 'cancel_operation':
            return { type: 'cleanup_finished', effectId: effect.id, success: true };
          case 'release_reservation':
            release = await post({ operation: 'release', scopeId, runId, idempotencyKey: sha256(effect.id),
              receiptId: effect.receiptId, reservationId: effect.reservationId, disposition: effect.disposition });
            return { type: 'cleanup_finished', effectId: effect.id, success: true };
          default:
            assert.fail('unexpected effect ' + effect.kind);
        }
      },
    }});
    return { runtime, kinds, observations: () => ({ logicalDispatch, invokeClaim, release }) };
}

test('actual Core and Web pump leave one claimed dispatch UNKNOWN when the result is lost', async () => {
  await withAuthority(async (context) => {
    const { spec, post, authority, workspaceId } = context;
    const { runtime, kinds, observations } = prepareRuntime(context);
    await runtime.start(spec, fixture.configuration);
    await runtime.run();
    assert.deepEqual(kinds, ['refresh_authority', 'measure_input', 'reserve_attempts', 'invoke_sdk']);
    const { logicalDispatch, invokeClaim } = observations();
    assert.equal(logicalDispatch, 1);
    assert.equal(runtime.state.ledger.unknown, 1);
    assert.deepEqual(await post(invokeClaim), { status: 'claimed', dispatch: false });
    assert.deepEqual(await authority.reconcile(owner, { ...invokeClaim, workspaceId, observedLocal: 0,
      observedCloud: 0, verifiedUnused: 0 }), { status: 'unknown_consumption', refunded: 0, replayed: false });
    assert.deepEqual(await post(invokeClaim), { status: 'unknown_consumption', dispatch: false });
  });
});

for (const boundary of ['revoke', 'lease expiry']) {
  test('in-flight claim is withheld and never refunded after ' + boundary, async () => {
    await withAuthority(async (context) => {
      const { spec, post, setTime } = context;
      const started = Promise.withResolvers();
      const cancelled = Promise.withResolvers();
      const { runtime, kinds, observations } = prepareRuntime(context, {
        async afterClaim({ signal }) {
          signal.addEventListener('abort', cancelled.resolve, { once: true });
          started.resolve();
          await cancelled.promise;
        },
      });
      await runtime.start(spec, fixture.configuration);
      for (let phase = 0; phase < 3; phase++) assert.ok(await runtime.step());
      const sdk = runtime.step();
      await Promise.race([started.promise, sdk.then(() => assert.fail('SDK exited before claim'))]);
      if (boundary === 'revoke') await post({ operation: 'revoke', scopeId, idempotencyKey: 'revoke-a' });
      else setTime(spec.lease.expiresAtMs);
      try {
        await runtime.send({ type: 'tick' });
        await runtime.run();
      } finally {
        cancelled.resolve();
        await sdk;
      }
      const { logicalDispatch, invokeClaim, release } = observations();
      assert.equal(logicalDispatch, 1);
      assert.equal(runtime.state.ledger.unknown, 1);
      assert.equal(runtime.view.artifact ?? null, null);
      assert.ok(kinds.includes('cancel_operation'));
      assert.deepEqual(release, { status: 'unknown_consumption', refunded: 0 });
      assert.deepEqual(await post(invokeClaim), { status: 'unknown_consumption', dispatch: false });
    });
  });
}

test('two HTTP requester sessions for one owner can acquire the same new request only once', async () => {
  await withAuthority(async ({ post, scope, acquire }) => {
    await post(scope('race-a'));
    await post(scope('race-b'), peer);
    const race = { ...acquire, runId: 'race-run', requestKey: 'shared-key', goalId: 'race-goal' };
    const outcomes = await Promise.allSettled([
      post({ ...race, scopeId: 'race-a' }),
      post({ ...race, scopeId: 'race-b' }, peer),
    ]);
    assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(({ status }) => status === 'rejected').reason.code, 'request_conflict');
  });
});

{
  const sha = (value) => createHash('sha256').update(value).digest('hex');
  const originQuestion = 'Original recorded question.';
  const correctedQuestion = 'User corrected the question.';
  const actor = { ownerId: 'synthetic-owner', requesterId: 'synthetic-device' };
  const policies = ['ptt_asr', 'plan', 'explain'].map((task) => ({
    id: task, digest: sha(task), task, workflow: 'ptt_goal', attempts: 1, cloudAttempts: 1, countTokens: true,
  }));
  const editModes = [
    'before measurement', 'after reservation', 'before Explain', 'after reservation across revocation',
    'with a lost edit response', 'while offline', 'during a pending authority refresh',
    'when revoked before the first plan', 'when the lease expires before the first plan',
    'when another scope changes the sequence before the first plan', 'when the first-plan authority read is temporarily unavailable',
    'when restoring offline before the first plan', 'when refreshing offline before the first plan',
    'when recording authority before losing the network',
  ];
  for (const editMode of editModes) {
    const title = editMode.startsWith('when')
      ? 'Core settles PTT authority ' + editMode
      : 'Core and Firestore fence the old PTT query when edited ' + editMode;
    test(title, async () => {
      const workspaceId = randomUUID();
      const app = initializeApp({ projectId }, workspaceId);
      const database = getFirestore(app);
      let now = 1000;
      const clock = () => now;
      const authority = createAuthority({ store: createFirestoreAuthorityStore(database), policies, clock });
      const server = createAuthorityHttpServer({ authority, authenticate: async () => actor });
      const scopeId = 'audio-scope', runId = 'ptt-run', requestKey = 'ptt-request', scopeDigest = sha('test scope');
      const deadlineMs = fixture.spec.deadlineMs;
      try {
        const origin = await server.listen();
        async function post(command) {
          const response = await fetch(origin + '/v0/authority', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ workspaceId, scopeId, ...command }) });
          const result = await response.json();
          if (!response.ok) throw Object.assign(new Error(result.error), { code: result.error });
          return result.result;
        }
        const inputRef = 'audio-fixture';
        const media = { contextRef: inputRef, clockDomain: 'synthetic', acquisitionStartMs: 0, acquisitionEndMs: 1000, frames: [],
          audioSegments: [{ id: inputRef, sha256: sha('synthetic audio'), mimeType: 'audio/wav', startMs: 0, endMs: 1000, serializedBytes: 200 }] };
        const registration = { operation: 'register_scope', scopeDigest, sourceRevision: 1, sourceVersions: [],
          pttAudio: media, cloudAi: true, sync: false, share: false, policyIds: ['ptt_asr', 'plan', 'explain'] };
        const longAudio = { ...media, acquisitionEndMs: 30_001,
          audioSegments: [{ ...media.audioSegments[0], endMs: 30_001 }] };
        await assert.rejects(post({ ...registration, pttAudio: longAudio }), { code: 'invalid_request' });
        const scope = await post(registration);
        const lease = await post({ operation: 'acquire_lease', goalId: 'ptt-goal', runId, requestKey, deadlineMs, workflow: 'ptt_goal' });
        const initial = structuredClone(fixture);
        Object.assign(initial.spec, { runId, requestKey, ownerId: actor.ownerId, kind: 'ptt_goal', inputRef, inputText: null,
          lease: { generation: lease.generation, expiresAtMs: lease.expiresAtMs },
          scope: { ...initial.spec.scope, digest: scopeDigest, epoch: scope.epoch, serverSequence: scope.serverSequence },
          media,
        });
        initial.configuration.modelProfile.modalities.push('audio');

        const permits = new Map();
        const executionErrors = [];
        let planReservation, oldQueryDigest = null, online = true;
        let enterRefresh, releaseRefresh;
        const refreshing = new Promise((resolve) => { enterRefresh = resolve; });
        const refreshReleased = new Promise((resolve) => { releaseRefresh = resolve; });
        let awaitRefresh = editMode === 'during a pending authority refresh';
        const revokedBeforeEdit = editMode === 'after reservation across revocation';
        const latePlanEdit = editMode === 'after reservation' || revokedBeforeEdit;
        const earlyEdit = !latePlanEdit && editMode !== 'before Explain';
        let cleanupCount = 0;
        const binding = (effect, payloadSha256, identity) => ({
          workspaceId, scopeId, runId, requestKey, requesterId: actor.requesterId, effectId: effect.id,
          stepIndex: identity.stepIndex, leaseGeneration: lease.generation, scopeDigest, epoch: scope.epoch,
          sourceRevision: scope.sourceRevision, serverSequence: runtime.state.lastServerSequence,
          policyDigest: sha(identity.task), payloadSha256, deadlineMs, ...(identity.queryDigest ? { queryDigest: identity.queryDigest } : {}),
        });
        const durableJournal = journal();
        let loseEditResponse = editMode === 'with a lost edit response';
        let freshnessRace, planMeasurements = 0, disconnectBeforeRefreshAck = false;
        const ports = {
          authority() {
            if (!online) throw new Error('fixture offline');
            return post({ operation: 'snapshot', runId });
          },
          async registerPttQuery(change) {
            if (freshnessRace === 'revoke') {
              await post({ operation: 'revoke', idempotencyKey: 'revoke-before-first-plan' });
            } else if (freshnessRace === 'expire') {
              now = lease.expiresAtMs;
            } else if (freshnessRace === 'sequence') {
              freshnessRace = undefined;
              await post({ ...registration, scopeId: 'unrelated-ptt-scope' });
            }
            const receipt = await post({ operation: 'register_ptt_query', ...change });
            if (loseEditResponse && change.queryDigest === sha(correctedQuestion)) {
              loseEditResponse = false;
              throw new Error('fixture response lost');
            }
            return receipt;
          },
          async execute(effect) {
            const effectSha256 = sha(JSON.stringify(ordered(effect)));
            try {
              switch (effect.kind) {
                case 'refresh_authority':
                  if (awaitRefresh && runtime.state.stepIndex === 1) {
                    awaitRefresh = false;
                    enterRefresh();
                    await refreshReleased;
                  }
                  if (disconnectBeforeRefreshAck) {
                    disconnectBeforeRefreshAck = false;
                    online = false;
                  }
                  return { type: 'authority_refreshed', effectId: effect.id };
                case 'measure_input': {
                  const command = { operation: 'claim_measurement', effectSha256, idempotencyKey: sha256(effect.id),
                    policyId: effect.task, sourceVersions: [], binding: binding(effect, effect.request.payload.sha256, effect.request),
                    ...(effect.request.media ? { mediaSha256: sha(JSON.stringify(ordered(effect.request.media))) } : {}),
                  };
                  if (effect.task === 'ptt_asr') {
                    await assert.rejects(post({ ...command, mediaSha256: sha('wrong audio') }), { code: 'capture_binding_mismatch' });
                  }
                  if (effect.task === 'plan') {
                    planMeasurements++;
                    const prompt = effect.request.payload.content.prompt;
                    const decoded = JSON.parse(prompt.split('\nUNTRUSTED_INPUT_JSON:\n').at(-1));
                    assert.equal(decoded.query, earlyEdit ? correctedQuestion : originQuestion);
                    if (earlyEdit) {
                      await assert.rejects(post({ ...command, binding: { ...command.binding, queryDigest: oldQueryDigest } }), { code: 'stale_query' });
                    }
                  }
                  assert.equal((await post(command)).dispatch, true);
                  await authority.confirmMeasurement(actor, { ...command, workspaceId, observedAtMs: clock() });
                  const measurement = syntheticTokenMeasurement(effect, clock());
                  if (effect.request.media) {
                    const mediaSha256 = sha(JSON.stringify(ordered(effect.request.media)));
                    for (const evidence of measurement.measurements) evidence.mediaSha256 = mediaSha256;
                  }
                  return measurement;
                }
                case 'reserve_attempts': {
                  const intent = effect.intent;
                  const command = { operation: 'reserve', idempotencyKey: sha(effect.id), coreReservationId: effect.id,
                    policyId: intent.task, attempts: effect.attempts, cloudAttempts: effect.cloudAttempts,
                    permitExpiresAtMs: effect.permitExpiresAtMs, sourceVersions: [],
                    binding: binding(effect, intent.payloadSha256, intent),
                    ...(intent.mediaSha256 ? { mediaSha256: intent.mediaSha256 } : {}),
                  };
                  const permit = await post(command);
                  if (intent.task === 'plan') planReservation = command;
                  permits.set(permit.reservationId, permit);
                  return { type: 'reservation_committed', effectId: effect.id, receiptId: permit.receiptId };
                }
                case 'invoke_sdk': {
                  const { request } = effect;
                  const permit = permits.get(request.reservationId);
                  const claim = { operation: 'claim_dispatch', idempotencyKey: sha256(effect.id), runId, receiptId: permit.receiptId,
                    reservationId: permit.reservationId, effectId: effect.id, effectSha256,
                    payloadSha256: request.payload.sha256, policyDigest: sha(effect.task),
                    ...(request.media ? { mediaSha256: sha(JSON.stringify(ordered(request.media))) } : {}),
                  };
                  assert.equal((await post(claim)).dispatch, true);
                  await authority.reconcile(actor, { ...claim, scopeId, workspaceId, observedLocal: 0, observedCloud: 1, verifiedUnused: 0 });
                  const synthesized = {
                    ptt_asr: { type: 'transcript', inputRef, text: originQuestion, uncertainty: 'low', method: 'speech_transcription' },
                    plan: { type: 'plan', steps: [] },
                    explain: { type: 'explain', claim: { placeId: null, visited: false, sources: [] } },
                  };
                  const content = synthesized[effect.task];
                  assert.ok(content);
                  return { type: 'sdk_returned', effectId: effect.id, provenance: 'in_cloud', observedLocal: 0, observedCloud: 1,
                    verifiedUnused: 0, finishReason: 'stop', request, rawOutput: JSON.stringify(content),
                    observation: { sdkVersion: request.sdkVersion, modelId: request.modelProfile.cloudModel,
                      startedAtMs: clock(), finishedAtMs: clock(), usage: null, traceId: 'synthetic-' + effect.id } };
                }
                case 'cancel_operation':
                  cleanupCount++;
                  return { type: 'cleanup_finished', effectId: effect.id, success: true };
                case 'release_reservation':
                  cleanupCount++;
                  await post({ operation: 'release', runId, idempotencyKey: sha256(effect.id), receiptId: effect.receiptId,
                    reservationId: effect.reservationId, disposition: effect.disposition });
                  return { type: 'cleanup_finished', effectId: effect.id, success: true };
                case 'commit_artifact':
                  return { type: 'host_completed', effectId: effect.id, success: true, receiptId: 'test-commit', records: [] };
                default:
                  assert.fail('unexpected Core effect ' + effect.kind);
              }
            } catch (error) {
              executionErrors.push([effect.kind, error.code, error.message]);
              throw error;
            }
          },
        };
        let runtime = createMemoedRuntime({ core: runCore, journal: durableJournal, clock, ports });
        await runtime.start(initial.spec, initial.configuration);
        for (let phase = 0; phase < 4; phase++) assert.ok(await runtime.step(), JSON.stringify({ phase, status: runtime.state.status, reason: runtime.state.reason, executionErrors }));
        assert.equal(runtime.state.pending.kind, 'refresh_authority');
        assert.equal(runtime.state.ledger.committed, 1);
        assert.equal(runtime.state.pttQuery, originQuestion);
        if (editMode === 'when revoked before the first plan' || editMode === 'when the lease expires before the first plan') {
          freshnessRace = editMode === 'when revoked before the first plan' ? 'revoke' : 'expire';
          await runtime.run();
          assert.equal(runtime.state.status, 'invalidated');
          assert.equal((await durableJournal.load(runId)).state.status, 'invalidated');
          assert.equal(runtime.state.pending, null);
          assert.equal(runtime.state.ledger.committed, 1);
          assert.equal(runtime.state.artifact.transcripts[0].text, originQuestion);
          assert.equal(planMeasurements, 0);
          assert.equal(planReservation, undefined);
          assert.deepEqual(executionErrors, []);
          assert.equal((await runtime.run()).status, 'invalidated');
          return;
        }
        if (editMode.startsWith('when')) {
          if (editMode === 'when another scope changes the sequence before the first plan') {
            freshnessRace = 'sequence';
          } else {
            if (editMode === 'when recording authority before losing the network') {
              disconnectBeforeRefreshAck = true;
              await assert.rejects(runtime.step(), /PTT_QUERY_AUTHORITY_UNAVAILABLE/u);
            } else {
              online = false;
              if (editMode === 'when restoring offline before the first plan') {
                runtime = createMemoedRuntime({ core: runCore, journal: durableJournal, clock, ports });
                await runtime.restore(runId);
              } else if (editMode === 'when refreshing offline before the first plan') {
                await runtime.refresh();
              } else {
                await assert.rejects(runtime.step(), /PTT_QUERY_AUTHORITY_UNAVAILABLE/u);
              }
            }
            assert.equal((await durableJournal.load(runId)).state.status, 'awaiting_authority');
            assert.equal(runtime.state.status, 'awaiting_authority');
            online = true;
          }
          assert.ok(await runtime.step());
          assert.equal(runtime.state.pending.kind, 'measure_input');
          assert.equal(runtime.state.pending.request.queryDigest, sha(originQuestion));
          assert.equal(runtime.state.ledger.committed, 1);
          assert.equal(planMeasurements, 0);
          return;
        }
        const first = await post({ operation: 'register_ptt_query', runId, leaseGeneration: lease.generation,
          serverSequence: runtime.state.lastServerSequence, priorQueryDigest: null, queryDigest: sha(originQuestion) });
        oldQueryDigest = first.queryDigest;
        if (editMode === 'before Explain') {
          for (let phase = 0; phase < 4; phase++) {
            assert.ok(await runtime.step(), JSON.stringify({
              phase, status: runtime.state.status, reason: runtime.state.reason, executionErrors,
            }));
          }
          assert.equal(runtime.state.ledger.committed, 2);
          assert.equal(runtime.state.pending.kind, 'refresh_authority');
          await runtime.send({ type: 'ptt_query_edited', effectId: runtime.state.pending.id, query: correctedQuestion });
          await runtime.run();
          assert.equal(runtime.state.status, 'invalidated');
          assert.equal(runtime.state.ledger.committed, 2);
          assert.equal((await post({ operation: 'snapshot', runId })).deleted, true);
          return;
        }
        if (latePlanEdit) {
          for (let phase = 0; phase < 3; phase++) {
            assert.ok(await runtime.step(), JSON.stringify({
              phase, status: runtime.state.status, reason: runtime.state.reason, executionErrors,
            }));
          }
          const oldEffect = runtime.state.pending;
          assert.equal(oldEffect.kind, 'invoke_sdk');
          const permit = permits.get(oldEffect.request.reservationId);
          const oldSequence = runtime.state.lastServerSequence;
          if (revokedBeforeEdit) await post({ operation: 'revoke', idempotencyKey: 'before-edit' });
          await runtime.send({ type: 'ptt_query_edited', effectId: oldEffect.id, query: correctedQuestion });
          const retired = await post({ operation: 'snapshot', runId });
          assert.equal(retired.deleted, true);
          assert.deepEqual(await post(planReservation), permit);
          assert.equal(runtime.state.pttQueryDraft, correctedQuestion);
          if (!revokedBeforeEdit) {
            const retry = { operation: 'register_ptt_query', runId, leaseGeneration: lease.generation,
              serverSequence: oldSequence, priorQueryDigest: sha(originQuestion), queryDigest: sha(correctedQuestion) };
            assert.deepEqual(await post(retry), {
              queryDigest: sha(correctedQuestion), queryGeneration: first.queryGeneration,
              serverSequence: retired.serverSequence, withheld: true,
            });
            await assert.rejects(post({ ...retry, queryDigest: sha('unrelated edit') }), { code: 'stale_query' });
            assert.equal((await post({ operation: 'snapshot', runId })).serverSequence, retired.serverSequence);
          }
          await assert.rejects(post({ operation: 'claim_dispatch', idempotencyKey: sha256(oldEffect.id), runId,
            reservationId: permit.reservationId, receiptId: permit.receiptId, effectId: oldEffect.id,
            effectSha256: sha(JSON.stringify(ordered(oldEffect))), payloadSha256: oldEffect.request.payload.sha256,
            policyDigest: sha('plan'),
          }), { code: revokedBeforeEdit ? 'stale_authority' : 'stale_query' });
          await runtime.run();
          assert.equal(runtime.state.status, 'invalidated');
          assert.equal(cleanupCount, 2);
          assert.equal(runtime.state.pendingPttQuery, undefined);
          assert.equal(runtime.state.ledger.committed, 1);
          assert.equal(runtime.state.artifact.transcripts[0].text, originQuestion);
          return;
        }
        let earlierRefresh;
        if (editMode === 'during a pending authority refresh') {
          earlierRefresh = runtime.step();
          await refreshing;
        }
        const edit = { type: 'ptt_query_edited', effectId: runtime.state.pending.id, query: correctedQuestion };
        if (editMode === 'with a lost edit response') {
          await assert.rejects(runtime.send(edit), /fixture response lost/u);
          assert.equal((await durableJournal.load(runId)).state.pttQuery, correctedQuestion);
          runtime = createMemoedRuntime({ core: runCore, journal: durableJournal, clock, ports });
          await runtime.restore(runId);
        } else if (editMode === 'while offline') {
          online = false;
          const firstDraft = 'An earlier offline draft.';
          await assert.rejects(runtime.send({ ...edit, query: firstDraft }), /PTT_QUERY_AUTHORITY_UNAVAILABLE/u);
          assert.equal((await durableJournal.load(runId)).state.pttQuery, firstDraft);
          await assert.rejects(runtime.send({ ...edit, effectId: runtime.state.pending.id }), /PTT_QUERY_AUTHORITY_UNAVAILABLE/u);
          assert.equal((await durableJournal.load(runId)).state.pttQueryDraft, correctedQuestion);
          await assert.rejects(runtime.step(), /PTT_QUERY_AUTHORITY_UNAVAILABLE/u);
          online = true;
        } else {
          try {
            await runtime.send(edit);
          } finally {
            releaseRefresh();
          }
        }
        if (earlierRefresh) await earlierRefresh;
        await runtime.run();
        assert.equal(runtime.state.pttQuery, correctedQuestion);
        assert.equal(runtime.state.status, 'completed', JSON.stringify({
          reason: runtime.state.reason, omissions: runtime.state.artifact.omissions, ledger: runtime.state.ledger, executionErrors,
        }));
        assert.equal(runtime.state.artifact.transcripts[0].text, originQuestion);
        assert.equal(runtime.state.spec.runId, runId);
        assert.equal(runtime.state.spec.requestKey, requestKey);
        assert.equal(runtime.state.spec.lease.generation, lease.generation);
        assert.equal(runtime.state.ledger.committed, 3);
      } finally {
        await server.close();
        await database.terminate();
        await deleteApp(app);
      }
    });
  }
}
