import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { createAuthority } from '../src/authority.mjs';

const owner = { ownerId: 'owner-a', requesterId: 'device-a' };
const peer = { ownerId: 'owner-a', requesterId: 'device-b' };
const stranger = { ownerId: 'owner-b', requesterId: 'device-a' };
const scopeDigest = 'a'.repeat(64);
const policyDigest = 'b'.repeat(64);
const payloadSha256 = 'c'.repeat(64);
const policies = [{
  id: 'text-policy',
  digest: policyDigest,
  workflow: 'text_goal',
  task: 'plan',
  attempts: 1,
  cloudAttempts: 1,
  countTokens: false,
}];

function harness(catalog = policies) {
  const records = new Map();
  let tail = Promise.resolve();
  let now = 1_000;
  let sequence = 0;
  let retryNext = false;
  let advanceOnRead;
  const store = {
    runTransaction(decide) {
      const transaction = tail.then(async () => {
        const attempt = async (commit) => {
          const writes = new Map();
          const result = await decide({
            get: async (key) => {
              if (advanceOnRead && key.includes(`/${advanceOnRead.collection}/`)) {
                now = advanceOnRead.time;
                advanceOnRead = undefined;
              }
              return structuredClone(records.get(key) ?? null);
            },
            set: (key, value) => writes.set(key, structuredClone(value)),
          });
          if (commit) {
            for (const [key, value] of writes) records.set(key, value);
          }
          return result;
        };
        if (retryNext) {
          retryNext = false;
          await attempt(false);
        }
        return attempt(true);
      });
      tail = transaction.catch(() => {});
      return transaction;
    },
  };
  const authority = createAuthority({ store, policies: catalog, clock: () => now, newId: () => `receipt-${++sequence}` });
  const execute = (actor, command) => authority.execute(actor, { workspaceId: 'workspace-a', ...command });

  return {
    execute,
    recordSource: async (actor, input) => authority.recordSource(actor, { workspaceId: 'workspace-a', ...input }),
    registerCaptureGrant: async (actor, input) => authority.registerCaptureGrant(actor, { workspaceId: 'workspace-a', ...input }),
    confirmMeasurement: async (actor, input) => authority.confirmMeasurement(actor, { workspaceId: 'workspace-a', ...input }),
    reconcile: async (actor, evidence) => authority.reconcile(actor, { workspaceId: 'workspace-a', ...evidence }),
    setTime: (value) => { now = value; },
    nextTransactionRetries: () => { retryNext = true; },
    advanceReadClock: (collection, time) => { advanceOnRead = { collection, time }; },
  };
}

const register = (scopeId = 'scope-a', extra = {}) => ({
  operation: 'register_scope',
  scopeId,
  scopeDigest,
  sourceRevision: 1,
  sourceVersions: [],
  cloudAi: true,
  sync: false,
  share: false,
  policyIds: ['text-policy'],
  ...extra,
});
const lease = (scopeId = 'scope-a', runId = 'run-a', requestKey = 'request-a') => ({
  operation: 'acquire_lease',
  goalId: 'goal-a',
  scopeId,
  runId,
  requestKey,
  workflow: 'text_goal',
  deadlineMs: 61_000,
});

function reservationOverrides(arguments_ = {}) {
  const { binding, ...rest } = arguments_;
  return {
    operation: 'reserve',
    idempotencyKey: 'reserve-a',
    policyId: 'text-policy',
    coreReservationId: 'run-a:7',
    attempts: 1,
    cloudAttempts: 1,
    permitExpiresAtMs: 60_000,
    sourceVersions: [],
    binding: {
      workspaceId: 'workspace-a', scopeId: 'scope-a', requestKey: 'request-a',
      requesterId: 'device-a', runId: 'run-a', effectId: 'run-a:7',
      stepIndex: 0, leaseGeneration: 1, scopeDigest, epoch: 1, sourceRevision: 1,
      serverSequence: 1, policyDigest, payloadSha256, deadlineMs: 61_000,
      ...binding,
    },
    ...rest,
  };
}

async function ready(catalog) {
  const h = harness(catalog);
  await h.execute(owner, register());
  await h.execute(owner, lease());
  return h;
}

const snapshot = { operation: 'snapshot', scopeId: 'scope-a', runId: 'run-a' };

function claimFor(permit, overrides = {}) {
  return {
    operation: 'claim_dispatch',
    idempotencyKey: 'claim-a',
    scopeId: 'scope-a',
    runId: 'run-a',
    reservationId: permit.reservationId,
    receiptId: permit.receiptId,
    effectId: 'run-a:8',
    effectSha256: 'd'.repeat(64),
    payloadSha256,
    policyDigest,
    ...overrides,
  };
}

function releaseFor(permit, overrides = {}) {
  return {
    operation: 'release', idempotencyKey: 'release-a', scopeId: 'scope-a', runId: 'run-a',
    reservationId: permit.reservationId, receiptId: permit.receiptId, disposition: 'verified_unused',
    ...overrides,
  };
}

test('snapshot exposes server observation and rejects actors outside the bound scope', async () => {
  const h = await ready();
  h.setTime(8_000);
  const before = await h.execute(owner, snapshot);
  assert.deepEqual(before, {
    ownerId: 'owner-a', scopeDigest, epoch: 1, sourceRevision: 1, cloudAi: true,
    sync: false, share: false, deleted: false, observedAtMs: 8_000,
    leaseGeneration: 1, serverSequence: 1, sourceVersions: [],
  });
  for (const actor of [peer, stranger]) {
    await assert.rejects(h.execute(actor, snapshot), { code: 'authority_denied' });
  }
});

test('competing devices cannot both acquire a lease for the same Goal', async () => {
  const h = harness();
  await h.execute(owner, register());
  await h.execute(peer, register('scope-b'));
  const results = await Promise.allSettled([
    h.execute(owner, lease()),
    h.execute(peer, lease('scope-b', 'run-b', 'request-b')),
  ]);
  assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(results.find(({ status }) => status === 'rejected').reason.code, 'lease_conflict');
});

test('expired lease does not turn the original request into another active run', async () => {
  const h = await ready();
  h.setTime(61_000);
  await assert.rejects(h.execute(owner, lease('scope-a', 'run-b')), { code: 'request_conflict' });
  await assert.rejects(h.execute(owner, lease()), { code: 'expired' });
});

test('reserve atomically deduplicates a retry and denies conflicting effect and step identities', async () => {
  const h = await ready();
  h.nextTransactionRetries();
  const command = reservationOverrides();
  const [first, retry] = await Promise.all([h.execute(owner, command), h.execute(owner, command)]);
  assert.deepEqual(first, retry);
  assert.equal(first.receiptId, 'receipt-1');
  assert.equal(first.reservationId, 'run-a:7');
  assert.equal(first.expiresAtMs, 31_000);
  await assert.rejects(h.execute(owner, reservationOverrides({
    binding: { payloadSha256: 'e'.repeat(64) },
  })), { code: 'idempotency_conflict' });
  await assert.rejects(h.execute(owner, reservationOverrides({
    idempotencyKey: 'reserve-other', coreReservationId: 'run-a:10', binding: { effectId: 'run-a:10' },
  })), { code: 'step_conflict' });
});

test('only current source/epoch/seq and a server-approved W can obtain a permit', async () => {
  const h = await ready();
  const variants = [
    [reservationOverrides({ binding: { serverSequence: 2 } }), 'stale_authority'],
    [reservationOverrides({ binding: { epoch: 0 } }), 'stale_authority'],
    [reservationOverrides({ binding: { sourceRevision: 0 } }), 'stale_authority'],
    [reservationOverrides({ binding: { policyDigest: 'e'.repeat(64) } }), 'policy_denied'],
    [reservationOverrides({ attempts: 2 }), 'policy_denied'],
  ];
  for (const [command, code] of variants) {
    await assert.rejects(h.execute(owner, command), { code });
  }
  await assert.rejects(h.execute(peer, reservationOverrides()), { code: 'authority_denied' });
  assert.equal((await h.execute(owner, reservationOverrides())).receiptId.startsWith('receipt-'), true);
});

test('one successful claim is granted for the separately bound SDK effect', async () => {
  const h = await ready();
  const permit = await h.execute(owner, reservationOverrides());
  await assert.rejects(h.execute(owner, claimFor(permit, {
    payloadSha256: 'f'.repeat(64),
  })), { code: 'binding_mismatch' });
  const command = claimFor(permit);
  const claims = await Promise.all([h.execute(owner, command), h.execute(owner, command)]);
  assert.deepEqual(claims.map((result) => result.dispatch), [true, false]);
  await assert.rejects(h.execute(owner, claimFor(permit, {
    idempotencyKey: 'another-claim', effectId: 'run-a:9',
  })), { code: 'binding_mismatch' });
});

test('equal-to-expiry and revocation before claim each yield zero new dispatch', async () => {
  const h = await ready();
  const permit = await h.execute(owner, reservationOverrides());
  h.setTime(31_000);
  await assert.rejects(h.execute(owner, claimFor(permit)), { code: 'expired' });
  const revoked = await ready();
  const nextPermit = await revoked.execute(owner, reservationOverrides());
  await revoked.execute(owner, { operation: 'revoke', scopeId: 'scope-a', idempotencyKey: 'revoke-a' });
  await assert.rejects(revoked.execute(owner, claimFor(nextPermit)), { code: 'stale_authority' });
});

test('a claim cannot be refunded without verified non-dispatch', async () => {
  const h = await ready();
  const permit = await h.execute(owner, reservationOverrides());
  await h.execute(owner, claimFor(permit));
  const result = await h.execute(owner, releaseFor(permit));
  assert.equal(result.refunded, 0);
  assert.equal(result.status, 'unknown_consumption');
  await assert.rejects(h.execute(owner, reservationOverrides({ idempotencyKey: 'reserve-retry' })), {
    code: 'step_conflict',
  });
});

test('an unclaimed permit releases its reservation once and cannot later dispatch', async () => {
  const h = await ready();
  const permit = await h.execute(owner, reservationOverrides());
  const release = releaseFor(permit);
  assert.deepEqual(await h.execute(owner, release), { status: 'verified_unused', refunded: 1 });
  assert.deepEqual(await h.execute(owner, release), { status: 'verified_unused', refunded: 0 });
  await assert.rejects(h.execute(owner, claimFor(permit)), { code: 'claim_closed' });
});

test('expired scope does not refresh authority or reopen a previously registered scope', async () => {
  const h = await ready();
  h.setTime(86_401_000);
  const result = await h.execute(owner, snapshot);
  assert.equal(result.deleted, true);
  assert.equal(result.cloudAi, false);
  await assert.rejects(h.execute(owner, register()), { code: 'expired' });
});

test('reservation cannot mint an unknown field into a server permit', async () => {
  const h = await ready();
  await assert.rejects(h.execute(owner, reservationOverrides({
    binding: { unexpected: 'unauthorized' },
  })), { code: 'invalid_request' });
  assert.equal((await h.execute(owner, reservationOverrides())).binding.unexpected, undefined);
});

test('a transaction can reconcile verified usage without permitting a new SDK send', async () => {
  const h = await ready();
  const permit = await h.execute(owner, reservationOverrides());
  const claim = claimFor(permit);
  await h.execute(owner, claim);
  await h.execute(owner, releaseFor(permit, { disposition: 'unknown_consumption' }));
  const evidence = {
    scopeId: 'scope-a', runId: 'run-a', reservationId: permit.reservationId,
    receiptId: permit.receiptId, effectId: claim.effectId, effectSha256: claim.effectSha256,
    observedLocal: 0, observedCloud: 1, verifiedUnused: 0,
  };
  await assert.rejects(h.execute(owner, { operation: 'reconcile', ...evidence }), {
    code: 'invalid_request',
  });
  const result = await h.reconcile(owner, evidence);
  assert.deepEqual(result, { status: 'reconciled', refunded: 0, replayed: false });
  assert.deepEqual(await h.reconcile(owner, evidence), { ...result, replayed: true });
  await assert.rejects(h.reconcile(owner, { ...evidence, observedCloud: 0 }), { code: 'outcome_conflict' });
  assert.deepEqual(await h.execute(owner, releaseFor(permit, { disposition: 'unknown_consumption' })), {
    status: 'reconciled', refunded: 0,
  });
  assert.deepEqual(await h.execute(owner, claim), { dispatch: false, status: 'reconciled' });
});

test('a rejected telemetry report cannot exceed the reserved W', async () => {
  const h = await ready();
  const permit = await h.execute(owner, reservationOverrides());
  const claim = claimFor(permit);
  await h.execute(owner, claim);
  const evidence = {
    scopeId: 'scope-a', runId: 'run-a', reservationId: permit.reservationId,
    receiptId: permit.receiptId, effectId: claim.effectId, effectSha256: claim.effectSha256,
    observedLocal: 1, observedCloud: 1, verifiedUnused: 0,
  };
  await assert.rejects(h.reconcile(owner, evidence), { code: 'invalid_outcome' });
  assert.deepEqual(await h.execute(owner, claim), { dispatch: false, status: 'claimed' });
});

function measurement(overrides = {}) {
  const { binding = {}, ...rest } = overrides;
  const command = reservationOverrides({ binding: { ...binding, effectId: 'run-a:5' } });
  return {
    operation: 'claim_measurement',
    idempotencyKey: 'measure-a',
    binding: command.binding,
    policyId: command.policyId,
    sourceVersions: [],
    effectSha256: '9'.repeat(64),
    ...rest,
  };
}

const measurementPolicies = [{ ...policies[0], countTokens: true }];

test('cloud measurement claims one send independently of inference reservation', async () => {
  const h = await ready(measurementPolicies);
  const request = measurement();
  h.setTime(1_100);
  const claims = await Promise.all([h.execute(owner, request), h.execute(owner, request)]);
  assert.deepEqual(claims, [
    { dispatch: true, status: 'claimed', expiresAtMs: 31_100 },
    { dispatch: false, status: 'unknown_consumption' },
  ]);
  await assert.rejects(h.execute(owner, reservationOverrides()), { code: 'measurement_required' });
  await h.confirmMeasurement(owner, {
    binding: request.binding, effectSha256: request.effectSha256, observedAtMs: 1_100,
  });
  assert.equal((await h.execute(owner, reservationOverrides())).reservationId, 'run-a:7');
  await assert.rejects(h.execute(owner, measurement({
    binding: { payloadSha256: 'e'.repeat(64) },
  })), { code: 'idempotency_conflict' });
});

test('measurement rejects stale authority before claiming a cloud send', async () => {
  const h = await ready(measurementPolicies);
  await h.execute(owner, { operation: 'revoke', scopeId: 'scope-a', idempotencyKey: 'revoke-a' });
  await assert.rejects(h.execute(owner, measurement()), { code: 'stale_authority' });
});

test('the same Goal cannot reserve a later step while the earlier outcome is unknown', async () => {
  const explanation = { ...policies[0], id: 'explain-policy', digest: '6'.repeat(64), task: 'explain' };
  const h = harness([...policies, explanation]);
  await h.execute(owner, register('scope-a', { policyIds: ['text-policy', 'explain-policy'] }));
  await h.execute(owner, lease());
  const stepTwo = reservationOverrides({
    idempotencyKey: 'reserve-b', policyId: 'explain-policy', coreReservationId: 'run-a:10',
    binding: { stepIndex: 1, effectId: 'run-a:10', policyDigest: explanation.digest },
  });
  await assert.rejects(h.execute(owner, stepTwo), { code: 'step_not_ready' });
  const permit = await h.execute(owner, reservationOverrides());
  const claim = claimFor(permit);
  await h.execute(owner, claim);
  await h.execute(owner, releaseFor(permit, { disposition: 'unknown_consumption' }));
  await assert.rejects(h.execute(owner, stepTwo), { code: 'step_not_ready' });
  await h.reconcile(owner, {
    scopeId: 'scope-a', runId: 'run-a', reservationId: permit.reservationId, receiptId: permit.receiptId,
    effectId: claim.effectId, effectSha256: claim.effectSha256, observedLocal: 0, observedCloud: 1,
    verifiedUnused: 0,
  });
  assert.equal((await h.execute(owner, stepTwo)).binding.stepIndex, 1);
});

const audioMember = { memberId: 'segment-1', kind: 'audio_chunk', durationMs: 9_000, sha256: '7'.repeat(64) };
const capturePolicies = [
  { ...policies[0], id: 'capture-asr', workflow: 'capture', task: 'capture_asr', capturePolicyId: 'capture-v1' },
  { ...policies[0], id: 'capture-memo', workflow: 'capture', task: 'memo', capturePolicyId: 'capture-v1', digest: '8'.repeat(64) },
];
const grant = { scopeId: 'scope-a', grantId: 'grant-a', contextSetId: 'context-a', policyId: 'capture-v1', attempts: 2, members: [audioMember] };
const captureLease = {
  ...lease(), workflow: 'capture', grantId: 'grant-a', audioChunks: 1, includeVision: false, deadlineMs: 360_000,
};
const captureMedia = {
  acquisitionEndMs: 9_000, acquisitionStartMs: 0,
  audioSegments: [{ endMs: 9_000, id: audioMember.memberId, mimeType: 'audio/wav',
    serializedBytes: 1000, sha256: audioMember.sha256, startMs: 0 }],
  clockDomain: 'clock-a', contextRef: grant.contextSetId, frames: [],
};
const hashManifest = (media) => createHash('sha256').update(JSON.stringify(media)).digest('hex');
const captureMediaSha256 = hashManifest(captureMedia);
const captureReserve = reservationOverrides({
  policyId: 'capture-asr', permitExpiresAtMs: 360_000,
  capture: { grantId: 'grant-a', mediaSha256: captureMediaSha256, members: [audioMember], manifest: captureMedia },
  binding: { deadlineMs: 360_000 },
});

async function captureHarness(grantInput = grant, catalog = capturePolicies) {
  const h = harness(catalog);
  await h.execute(owner, register('scope-a', { policyIds: catalog.map((policy) => policy.id) }));
  const issued = await h.registerCaptureGrant(owner, grantInput);
  assert.equal(issued.policyId, 'capture-v1');
  assert.equal(issued.attempts, 2);
  return h;
}

test('capture grant rejects oversized or modified completed audio members', async () => {
  const h = await captureHarness();
  await assert.rejects(h.registerCaptureGrant(owner, {
    ...grant, grantId: 'grant-b', contextSetId: 'context-b', members: [{ ...audioMember, durationMs: 10_001 }],
  }), { code: 'invalid_capture_manifest' });
  await h.execute(owner, captureLease);
  await assert.rejects(h.execute(owner, {
    ...captureReserve, capture: { ...captureReserve.capture, members: [{ ...audioMember, sha256: 'a'.repeat(64) }] },
  }), { code: 'capture_binding_mismatch' });
  assert.equal((await h.execute(owner, captureReserve)).reservationId, 'run-a:7');
});

test('Capture does not authorize a manifest for a different member or ContextSet', async () => {
  const h = await captureHarness();
  await h.execute(owner, captureLease);
  const differentAudio = { ...captureMedia, audioSegments: [{ ...captureMedia.audioSegments[0], sha256: '5'.repeat(64) }] };
  for (const manifest of [differentAudio, { ...captureMedia, contextRef: 'other-context' }]) {
    await assert.rejects(h.execute(owner, {
      ...captureReserve, capture: { ...captureReserve.capture, manifest, mediaSha256: hashManifest(manifest) },
    }), { code: 'capture_binding_mismatch' });
  }
  await assert.rejects(h.execute(owner, {
    ...captureReserve, capture: { ...captureReserve.capture, mediaSha256: '5'.repeat(64) },
  }), { code: 'capture_binding_mismatch' });
  assert.equal((await h.execute(owner, captureReserve)).reservationId, 'run-a:7');
});

test('Capture Vision approves only images in the registered ContextSet', async () => {
  const vision = { ...capturePolicies[0], id: 'capture-vision', task: 'vision', digest: '4'.repeat(64) };
  const crop = { memberId: 'crop-a', kind: 'image', sha256: '6'.repeat(64) };
  const h = await captureHarness({ ...grant, members: [crop] }, [vision, capturePolicies[1]]);
  await h.execute(owner, { ...captureLease, audioChunks: 0, includeVision: true });
  const manifest = { ...captureMedia, audioSegments: [],
    frames: [{ acquiredEndMs: 1_010, acquiredStartMs: 990, id: crop.memberId, mimeType: 'image/png',
      serializedBytes: 500, sha256: crop.sha256 }] };
  const command = { ...captureReserve, policyId: vision.id, binding: { ...captureReserve.binding, policyDigest: vision.digest },
    capture: { ...captureReserve.capture, members: [crop], manifest, mediaSha256: hashManifest(manifest) } };
  const extraAudio = { ...manifest, audioSegments: captureMedia.audioSegments };
  await assert.rejects(h.execute(owner, {
    ...command, capture: { ...command.capture, manifest: extraAudio, mediaSha256: hashManifest(extraAudio) },
  }), { code: 'capture_binding_mismatch' });
  assert.equal((await h.execute(owner, command)).reservationId, 'run-a:7');
});

test('capture admission accepts media metadata only through the approved grant input', async () => {
  const h = await captureHarness(grant, [capturePolicies[0], { ...capturePolicies[1], countTokens: true }]);
  await h.execute(owner, captureLease);
  const alias = { mediaSha256: 'a'.repeat(64) };
  await assert.rejects(h.execute(owner, { ...captureReserve, ...alias }), { code: 'capture_binding_mismatch' });
  const permit = await h.execute(owner, captureReserve);
  const claim = claimFor(permit, { mediaSha256: captureReserve.capture.mediaSha256 });
  await h.execute(owner, claim);
  await h.reconcile(owner, {
    scopeId: 'scope-a', runId: 'run-a', reservationId: permit.reservationId, receiptId: permit.receiptId,
    effectId: claim.effectId, effectSha256: claim.effectSha256, observedLocal: 0, observedCloud: 1, verifiedUnused: 0,
  });
  const memo = reservationOverrides({
    policyId: 'capture-memo', idempotencyKey: 'reserve-memo', coreReservationId: 'run-a:10',
    permitExpiresAtMs: 360_000,
    binding: { stepIndex: 1, effectId: 'run-a:10', policyDigest: capturePolicies[1].digest, deadlineMs: 360_000 },
  });
  const measureMemo = {
    operation: 'claim_measurement', policyId: memo.policyId, idempotencyKey: 'measure-memo',
    binding: { ...memo.binding, effectId: 'run-a:9' }, effectSha256: 'd'.repeat(64), sourceVersions: [],
  };
  await assert.rejects(h.execute(owner, { ...measureMemo, ...alias }), { code: 'capture_binding_mismatch' });
  await assert.rejects(h.execute(owner, { ...memo, ...alias }), { code: 'capture_binding_mismatch' });
  assert.equal((await h.execute(owner, measureMemo)).dispatch, true);
  await h.confirmMeasurement(owner, { ...measureMemo, observedAtMs: 1_000 });
  assert.equal((await h.execute(owner, memo)).reservationId, 'run-a:10');
});

test('capture grant expiry is a hard upper bound on the issued permit', async () => {
  const h = await captureHarness();
  await h.execute(owner, captureLease);
  h.setTime(298_000);
  const permit = await h.execute(owner, captureReserve);
  assert.equal(permit.expiresAtMs, 301_000);
  h.setTime(301_000);
  await assert.rejects(h.execute(owner, claimFor(permit, { mediaSha256: captureMediaSha256 })), { code: 'expired' });
  await assert.rejects(h.registerCaptureGrant(owner, { ...grant, grantId: 'grant-b' }), { code: 'capture_grant_conflict' });
});

test('server-approved W closes the Goal budget even after prior usage has been reconciled', async () => {
  const plan = { ...policies[0], attempts: 2 };
  const explain = { ...policies[0], id: 'explain-policy', digest: '6'.repeat(64), task: 'explain' };
  const h = harness([plan, explain]);
  await h.execute(owner, register('scope-a', { policyIds: ['text-policy', 'explain-policy'] }));
  await h.execute(owner, lease());
  const permit = await h.execute(owner, reservationOverrides({ attempts: 2 }));
  const claim = claimFor(permit);
  await h.execute(owner, claim);
  await h.reconcile(owner, {
    scopeId: 'scope-a', runId: 'run-a', reservationId: permit.reservationId, receiptId: permit.receiptId,
    effectId: claim.effectId, effectSha256: claim.effectSha256, observedLocal: 1, observedCloud: 1,
    verifiedUnused: 0,
  });
  await assert.rejects(h.execute(owner, reservationOverrides({
    idempotencyKey: 'reserve-b', policyId: 'explain-policy', coreReservationId: 'run-a:10',
    binding: { stepIndex: 1, effectId: 'run-a:10', policyDigest: explain.digest },
  })), { code: 'budget_exhausted' });
});

test('a local-only scope cannot open a remote lease', async () => {
  const h = harness();
  await h.execute(owner, register('scope-a', { cloudAi: false }));
  await assert.rejects(h.execute(owner, lease()), { code: 'authority_denied' });
});

test('reservation rejects a mismatch between outer scope and binding scope', async () => {
  const h = await ready();
  await assert.rejects(h.execute(owner, reservationOverrides({
    scopeId: 'scope-a', binding: { scopeId: 'unrelated-scope' },
  })), { code: 'authority_denied' });
});

test('capture claim requires the media digest recorded at reservation', async () => {
  const h = await captureHarness();
  await h.execute(owner, captureLease);
  const permit = await h.execute(owner, captureReserve);
  const claim = claimFor(permit, { mediaSha256: 'a'.repeat(64) });
  await assert.rejects(h.execute(owner, claim), { code: 'binding_mismatch' });
  assert.equal((await h.execute(owner, { ...claim, mediaSha256: captureMediaSha256 })).dispatch, true);
});

test('a duplicate measurement binds the new idempotency key to the same identity', async () => {
  const h = await ready(measurementPolicies);
  assert.equal((await h.execute(owner, measurement())).dispatch, true);
  const replay = measurement({ idempotencyKey: 'another-measurement' });
  assert.equal((await h.execute(owner, replay)).dispatch, false);
  await h.execute(owner, register('scope-b'));
  await h.execute(owner, { ...lease('scope-b', 'run-b', 'request-b'), goalId: 'goal-b' });
  await assert.rejects(h.execute(owner, measurement({
    idempotencyKey: replay.idempotencyKey,
    binding: { scopeId: 'scope-b', runId: 'run-b', requestKey: 'request-b', serverSequence: 2 },
  })), { code: 'idempotency_conflict' });
  await assert.rejects(h.execute(owner, { ...replay, effectSha256: 'd'.repeat(64) }), { code: 'idempotency_conflict' });
});

test('a new source revision invalidates an older scope and permit even after refreshing serverSequence', async () => {
  const h = harness();
  const source = {
    sourceId: 'source-a', contentRevision: 1, rowRevision: 1, tombstoneGeneration: 0, contentDigest: 'a'.repeat(64),
  };
  await h.recordSource(owner, { source, expectedRowRevision: 0, deleted: false });
  await h.execute(owner, register('scope-a', { sourceVersions: [source] }));
  await h.execute(owner, lease());
  const before = await h.execute(owner, snapshot);
  const permit = await h.execute(owner, reservationOverrides({
    sourceVersions: [source], binding: { serverSequence: before.serverSequence },
  }));
  await h.recordSource(owner, {
    expectedRowRevision: 1, deleted: false,
    source: { ...source, rowRevision: 2, contentRevision: 2, contentDigest: 'f'.repeat(64) },
  });
  const after = await h.execute(owner, snapshot);
  assert.equal(after.sourceVersions[0].rowRevision, 2);
  assert.equal(after.cloudAi, false);
  await assert.rejects(h.execute(owner, {
    ...lease('scope-a', 'run-b', 'request-b'), goalId: 'goal-b',
  }), { code: 'stale_authority' });
  assert.ok(after.serverSequence > before.serverSequence);
  await assert.rejects(h.execute(owner, claimFor(permit)), { code: 'stale_authority' });
  await assert.rejects(h.execute(owner, reservationOverrides({
    idempotencyKey: 'reserve-new', sourceVersions: [source], binding: { serverSequence: after.serverSequence },
  })), { code: 'stale_authority' });
});

test('an expired lease with an unknown claim does not grant new Goal budget to another device', async () => {
  const h = harness();
  await h.execute(owner, register());
  await h.execute(peer, register('scope-b'));
  await h.execute(owner, lease());
  const permit = await h.execute(owner, reservationOverrides({ binding: { serverSequence: 2 } }));
  await h.execute(owner, claimFor(permit));
  h.setTime(61_000);
  await assert.rejects(h.execute(peer, {
    ...lease('scope-b', 'run-b', 'request-b'), deadlineMs: 120_000,
  }), { code: 'unresolved_run' });
});

test('a release key cannot change the disposition of a prior mutation', async () => {
  const h = await ready();
  const permit = await h.execute(owner, reservationOverrides());
  await h.execute(owner, releaseFor(permit, { disposition: 'unknown_consumption' }));
  await assert.rejects(h.execute(owner, releaseFor(permit)), { code: 'idempotency_conflict' });
  const corrected = releaseFor(permit, { idempotencyKey: 'verified-after-unknown' });
  assert.deepEqual(await h.execute(owner, corrected), { status: 'verified_unused', refunded: 1 });
});

test('the same revoke key cannot affect another scope', async () => {
  const h = await ready();
  await h.execute(owner, register('scope-b'));
  const revoke = { operation: 'revoke', scopeId: 'scope-a', idempotencyKey: 'revoke-a' };
  await h.execute(owner, revoke);
  await assert.rejects(h.execute(owner, { ...revoke, scopeId: 'scope-b' }), { code: 'idempotency_conflict' });
  const stillLive = await h.execute(owner, { operation: 'snapshot', scopeId: 'scope-b' });
  assert.equal(stillLive.cloudAi, true);
});

test('measurement or lease expiry during a reservation read forbids a new permit', async () => {
  const h = await ready(measurementPolicies);
  const measure = measurement();
  await h.execute(owner, measure);
  await h.confirmMeasurement(owner, {
    binding: measure.binding, effectSha256: measure.effectSha256, observedAtMs: 1_000,
  });
  h.advanceReadClock('measurements', 61_000);
  await assert.rejects(h.execute(owner, reservationOverrides()), { code: 'measurement_required' });
});

test('a settled or unused expired run can yield the Goal only to a verified new request', async () => {
  const h = harness();
  await h.execute(owner, register());
  await h.execute(peer, register('scope-b'));
  await h.execute(owner, lease());
  h.setTime(61_000);
  const newLease = { ...lease('scope-b', 'run-b', 'request-b'), deadlineMs: 120_000 };
  await assert.rejects(h.execute(peer, newLease), { code: 'explicit_request_required' });
  const granted = await h.execute({ ...peer, explicitRequest: true }, newLease);
  assert.equal(granted.generation, 2);
  assert.equal(granted.runId, 'run-b');
});

test('source metadata cannot roll an established access or judgment revision backward', async () => {
  const h = harness();
  const source = {
    sourceId: 'source-a', contentRevision: 1, rowRevision: 1, tombstoneGeneration: 0,
    contentDigest: 'a'.repeat(64), accessEpoch: 5, judgmentRevision: 7,
  };
  await h.recordSource(owner, { source, expectedRowRevision: 0, deleted: false });
  for (const changed of [{ ...source, accessEpoch: 4 }, { ...source, judgmentRevision: undefined }]) {
    await assert.rejects(h.recordSource(owner, {
      source: { ...changed, rowRevision: 2 }, expectedRowRevision: 1, deleted: false,
    }), { code: 'source_conflict' });
  }
});

test('a superseded lease cannot authorize a first dispatch after server clock rollback', async () => {
  const h = harness();
  await h.execute(owner, register());
  await h.execute(peer, register('scope-b'));
  await h.execute(owner, lease());
  const permit = await h.execute(owner, reservationOverrides({ binding: { serverSequence: 2 } }));
  h.setTime(61_000);
  await h.execute({ ...peer, explicitRequest: true }, {
    ...lease('scope-b', 'run-b', 'request-b'), deadlineMs: 120_000,
  });
  h.setTime(1_000);
  await assert.rejects(h.execute(owner, claimFor(permit)), { code: 'stale_lease' });
});

test('a newer request cannot get another budget from an already used scope', async () => {
  const h = await ready();
  h.setTime(61_000);
  await assert.rejects(h.execute({ ...owner, explicitRequest: true }, {
    ...lease('scope-a', 'run-b', 'request-b'), deadlineMs: 120_000,
  }), { code: 'scope_conflict' });
});
