import { createHash } from 'node:crypto';

export const androidTextPolicies = ['plan', 'explain'].map((task, index) => ({ attempts: 1, cloudAttempts: 1,
  countTokens: true, androidQuestion: true, id: 'android-text-' + task, task, digest: String(index + 6).repeat(64),
  workflow: 'text_goal' }));

export const androidVoicePolicies = ['ptt_asr', 'plan', 'explain'].map((task, index) => ({ attempts: 1, cloudAttempts: 1,
  countTokens: true, androidQuestion: true, id: 'android-voice-' + task, task, digest: String(index + 1).repeat(64),
  workflow: 'ptt_goal' }));

/**
 * Opens an Android typed run bound to one original, then measures, reserves, dispatches and verifies its plan.
 * The explanation is never started, as when Core renders it from the read original. `reconcile: false` leaves
 * the plan dispatch claimed but unverified. `measureExplanation: true` then measures the explanation and stops
 * before reserving it, so that step is measured but never settled.
 */
export async function planOnlyRun({ authority, actor, workspaceId, runId, deadlineMs = 46_000, now, reconcile = true,
  measureExplanation = false, policies = androidTextPolicies, sources, attempts = policies[0].attempts,
  observation = { observedCloud: 1 }, localUnavailable = false, beforeCloudClaim = async () => {} }) {
  const textInputSha256 = createHash('sha256').update('Which synthetic note mentions ' + runId + '?').digest('hex');
  const original = sources ?? [{ sourceId: 'local-' + runId, contentRevision: 1, rowRevision: 1, contentDigest: 'c'.repeat(64),
    tombstoneGeneration: 0, accessEpoch: 1 }];
  const scopeDigest = createHash('sha256').update('scope ' + runId).digest('hex');
  const policyIds = policies.map(({ id }) => id);
  // Android runs use the Android entry points; other device lanes the shared ones.
  const android = actor.role === 'android_requester';
  const approve = (...args) => android ? authority.approveAndroidQuestionScope(...args) : authority.approveDeviceQuestionScope(...args);
  const confirm = (...args) => android ? authority.verifyAndroidQuestionOutcome(...args) : authority.verifyDeviceQuestionOutcome(...args);
  await approve(actor, { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
    scopeDigest, deadlineMs, textInputSha256, sourceVersions: original, policyIds }, () => true);
  await authority.execute(actor, { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest, sourceRevision: 1,
    sourceVersions: original, cloudAi: true, sync: false, share: false, policyIds, textInputSha256 });
  const lease = await authority.execute(actor, { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
    requestKey: runId, workflow: 'text_goal', deadlineMs });
  const current = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: runId, runId });
  const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId,
    effectId: runId + ':measure', stepIndex: 0, leaseGeneration: lease.generation, epoch: current.epoch,
    sourceRevision: current.sourceRevision, serverSequence: current.serverSequence, deadlineMs, scopeDigest,
    policyDigest: policies[0].digest, payloadSha256: '1'.repeat(64) };
  const verify = { workspaceId, scopeId: runId, runId, scopeDigest, receiptSha256: 'f'.repeat(64) };
  const observed = (extra = {}) => (input) => ({ evidenceId: runId + ':' + input.kind, bindingSha256: input.bindingSha256,
    kind: input.kind, observedAtMs: now(), ...extra });
  const hybridMode = policies[0].androidHybrid === true
    ? { selectedMode: localUnavailable || attempts === 2 ? 'prefer_on_device' : 'only_in_cloud' } : {};
  await authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
    idempotencyKey: runId + ':measure', binding, policyId: policies[0].id, effectSha256: 'b'.repeat(64),
    sourceVersions: original, textInputSha256, ...hybridMode });
  await confirm(actor, { ...verify, operation: 'question_verify_measurement', effectId: runId + ':measure',
    effectSha256: 'b'.repeat(64) }, observed(localUnavailable ? { localUnavailable: true } : {}));
  if (localUnavailable) {
    hybridMode.selectedMode = 'only_in_cloud';
    const fresh = { ...binding, effectId: runId + ':measure-cloud' };
    const claim = { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
      idempotencyKey: runId + ':measure-cloud', binding: fresh, policyId: policies[0].id,
      effectSha256: 'c'.repeat(64), sourceVersions: original, textInputSha256, ...hybridMode };
    await beforeCloudClaim(claim);
    await authority.execute(actor, claim);
    await confirm(actor, { ...verify, operation: 'question_verify_measurement', effectId: fresh.effectId,
      effectSha256: 'c'.repeat(64) }, observed({ evidenceId: runId + ':cloud-measurement' }));
  }
  const permit = await authority.execute(actor, { operation: 'reserve', workspaceId, scopeId: runId, runId,
    idempotencyKey: runId + ':reserve', coreReservationId: runId + ':reservation',
    binding: { ...binding, effectId: runId + ':reservation' }, policyId: policies[0].id, attempts, cloudAttempts: 1,
    permitExpiresAtMs: 20_000, sourceVersions: original, textInputSha256, ...hybridMode });
  await authority.execute(actor, { operation: 'claim_dispatch', workspaceId, scopeId: runId, runId, idempotencyKey: runId + ':invoke',
    effectId: runId + ':invoke', effectSha256: '3'.repeat(64), reservationId: runId + ':reservation', receiptId: permit.receiptId,
    payloadSha256: binding.payloadSha256, policyDigest: policies[0].digest, textInputSha256 });
  if (reconcile) {
    await confirm(actor, { ...verify, operation: 'question_verify_invocation',
      effectId: runId + ':invoke', effectSha256: '3'.repeat(64) }, observed(observation));
  }
  if (measureExplanation) {
    const later = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: runId, runId });
    const explain = { ...binding, effectId: runId + ':explain-measure', stepIndex: 1, serverSequence: later.serverSequence,
      policyDigest: policies[1].digest, payloadSha256: '2'.repeat(64) };
    const claimed = await authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
      idempotencyKey: runId + ':explain-measure', binding: explain, policyId: policies[1].id,
      effectSha256: '4'.repeat(64), sourceVersions: original, textInputSha256 });
    if (claimed.dispatch !== true) throw new Error('explanation measurement was not admitted');
    await confirm(actor, { ...verify, operation: 'question_verify_measurement',
      effectId: runId + ':explain-measure', effectSha256: '4'.repeat(64) }, observed({ evidenceId: runId + ':explain-measurement' }));
  }
  return { deadlineMs, lease, read: { operation: 'completed_question_snapshot', workspaceId, scopeId: runId, runId, scopeDigest } };
}

/**
 * Opens an Android voice run (no original) and measures, reserves, dispatches and verifies its transcription, the
 * step a voice Cloud AI question opens first. The run is not completed: its plan and explanation never start.
 */
export async function asrOnlyVoiceRun({ authority, actor, workspaceId, runId, deadlineMs = 46_000, now,
  policies = androidVoicePolicies }) {
  const android = actor.role === 'android_requester';
  const approve = (...args) => android ? authority.approveAndroidQuestionScope(...args) : authority.approveDeviceQuestionScope(...args);
  const confirm = (...args) => android ? authority.verifyAndroidQuestionOutcome(...args) : authority.verifyDeviceQuestionOutcome(...args);
  const pttAudio = { acquisitionEndMs: 5_000, acquisitionStartMs: 1_000,
    audioSegments: [{ endMs: 5_000, id: 'voice-' + runId, mimeType: 'audio/wav', serializedBytes: 8_000,
      sha256: 'a'.repeat(64), startMs: 1_000 }], clockDomain: 'demo', contextRef: 'audio-' + runId, frames: [] };
  const pttAudioSha256 = createHash('sha256').update(JSON.stringify(pttAudio)).digest('hex');
  const scopeDigest = createHash('sha256').update('voice scope ' + runId).digest('hex');
  const policyIds = policies.map(({ id }) => id);
  await approve(actor, { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
    scopeDigest, deadlineMs, pttAudioSha256, policyIds }, () => true);
  await authority.execute(actor, { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest, sourceRevision: 1,
    sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds, pttAudio });
  const lease = await authority.execute(actor, { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId,
    requestKey: runId, workflow: 'ptt_goal', deadlineMs });
  const current = await authority.execute(actor, { operation: 'snapshot', workspaceId, scopeId: runId, runId });
  const binding = { workspaceId, scopeId: runId, runId, requestKey: runId, requesterId: actor.requesterId,
    effectId: runId + ':measure', stepIndex: 0, leaseGeneration: lease.generation, epoch: current.epoch,
    sourceRevision: current.sourceRevision, serverSequence: current.serverSequence, deadlineMs, scopeDigest,
    policyDigest: policies[0].digest, payloadSha256: 'c'.repeat(64) };
  const verify = { workspaceId, scopeId: runId, runId, scopeDigest, receiptSha256: 'e'.repeat(64) };
  const observed = (extra = {}) => (input) => ({ evidenceId: runId + ':' + input.kind, bindingSha256: input.bindingSha256,
    kind: input.kind, observedAtMs: now(), ...extra });
  await authority.execute(actor, { operation: 'claim_measurement', workspaceId, scopeId: runId, runId,
    idempotencyKey: runId + ':measure', binding, policyId: policies[0].id, effectSha256: 'b'.repeat(64),
    sourceVersions: [], mediaSha256: pttAudioSha256 });
  await confirm(actor, { ...verify, operation: 'question_verify_measurement',
    effectId: runId + ':measure', effectSha256: 'b'.repeat(64) }, observed());
  const permit = await authority.execute(actor, { operation: 'reserve', workspaceId, scopeId: runId, runId,
    idempotencyKey: runId + ':reserve', coreReservationId: runId + ':reservation',
    binding: { ...binding, effectId: runId + ':reservation' }, policyId: policies[0].id, attempts: 1, cloudAttempts: 1,
    permitExpiresAtMs: 20_000, sourceVersions: [], mediaSha256: pttAudioSha256 });
  await authority.execute(actor, { operation: 'claim_dispatch', workspaceId, scopeId: runId, runId, idempotencyKey: runId + ':invoke',
    effectId: runId + ':asr', effectSha256: '4'.repeat(64), reservationId: runId + ':reservation', receiptId: permit.receiptId,
    payloadSha256: binding.payloadSha256, policyDigest: binding.policyDigest, mediaSha256: pttAudioSha256 });
  await confirm(actor, { ...verify, operation: 'question_verify_invocation',
    effectId: runId + ':asr', effectSha256: '4'.repeat(64) }, observed({ observedCloud: 1 }));
  return { deadlineMs, lease, read: { operation: 'completed_question_snapshot', workspaceId, scopeId: runId, runId, scopeDigest } };
}
