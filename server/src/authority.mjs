import { createHash, randomUUID } from 'node:crypto';
import { validPttAudioManifest, validSignedFields } from '../authority/capability-wire.mjs';

const DAY_MS = 86_400_000;
const WINDOWS_QUESTION_MAX_MS = 95_000; // 90-second app window plus requester clock tolerance.
const ANDROID_QUESTION_MAX_MS = 50_000; // 45-second app window plus requester clock tolerance.
const IOS_QUESTION_MAX_MS = 95_000; // 90-second iPhone question window plus requester clock tolerance.
const WEB_QUESTION_MAX_MS = 95_000; // 90-second Chrome goal window plus requester clock tolerance.
const EVENT_RETENTION_MS = 30 * DAY_MS;

// Device question lanes. Each enrolled device role has its own session, grant, claim and
// evidence records and its own policy flag, so a grant or policy of one lane never
// admits another lane's device. textSources: 'required' binds one or more consented
// originals to a typed question; 'none' binds none (the device reads no original).
// Null prototype: a role string such as "constructor" is never a lane.
export const deviceQuestionLanes = Object.freeze(Object.assign(Object.create(null), Object.fromEntries([
  ['android_requester', { platform: 'android', policyFlag: 'androidQuestion', voice: true, textSources: 'required',
    maxMs: ANDROID_QUESTION_MAX_MS }],
  ['ios_requester', { platform: 'ios', policyFlag: 'iosQuestion', voice: true, textSources: 'optional',
    maxMs: IOS_QUESTION_MAX_MS }],
  ['web_requester', { platform: 'web', policyFlag: 'webQuestion', voice: false, textSources: 'required',
    maxMs: WEB_QUESTION_MAX_MS }],
].map(([role, lane]) => [role, Object.freeze({ ...lane, role, sessions: lane.platform + 'DeviceSessions',
  grants: lane.platform + 'QuestionScopes', effects: lane.platform + 'QuestionEffects',
  evidence: lane.platform + 'QuestionEvidence' })]))));
const devicePolicyFlags = Object.values(deviceQuestionLanes).map((lane) => lane.policyFlag);
const laneByPlatform = new Map(Object.values(deviceQuestionLanes).map((lane) => [lane.platform, lane]));

// The lane of a typed device scope. Android scopes predate the lane field and carry none.
function scopeLane(scope) {
  return scope.deviceLane === undefined ? deviceQuestionLanes.android_requester : laneByPlatform.get(scope.deviceLane);
}

// Route-acceptance record of a device question run (memoed-authority-export/v1).
// The path is deterministic per event, so a replayed decision rewrites the same document.
function recordQuestionEvent(tx, key, runId, kind, at, id = '') {
  tx.set(key('questionEvents', [runId, kind, id]), { runId, kind, at, deleteAfterMs: at + EVENT_RETENTION_MS });
}
const PERMIT_MS = 30_000;
const CAPTURE_MS = 300_000;
const captureLimits = { capture_asr: 12, vision: 1, memo: 1 };
const goalLimits = new Map([
  ['text_goal', 2], ['prepare', 2], ['ptt_goal', 3], ['capture', 14], ['extract', 1],
]);

function requireAuthority(condition, code = 'invalid_request') {
  if (!condition) throw Object.assign(new Error(code), { code });
}

function validId(value, limit = 128) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && !/[^A-Za-z0-9._:-]/u.test(value);
}

const counter = (value) => Number.isSafeInteger(value) && value >= 0;
const digest = (value) => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value);

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}

function hash(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function sourceVersions(values) {
  requireAuthority(Array.isArray(values) && values.length <= 128);
  const ids = new Set();
  return values.map((source) => {
    const { sourceId, contentRevision, rowRevision, contentDigest, tombstoneGeneration, accessEpoch, judgmentRevision } = source ?? {};
    requireAuthority(validId(sourceId) && !ids.has(sourceId) && digest(contentDigest));
    requireAuthority([contentRevision, rowRevision, tombstoneGeneration].every(counter));
    const result = { sourceId, contentRevision, rowRevision, contentDigest, tombstoneGeneration };
    for (const [field, value] of [['accessEpoch', accessEpoch], ['judgmentRevision', judgmentRevision]]) {
      if (value !== undefined) {
        requireAuthority(counter(value));
        result[field] = value;
      }
    }
    ids.add(sourceId);
    return result;
  });
}

function stepsFor({ workflow, audioChunks = 0, includeVision = false, analysisOnly = false }) {
  if (workflow === 'text_goal') return ['plan', 'explain'];
  if (workflow === 'ptt_goal') return ['ptt_asr', 'plan', 'explain'];
  if (workflow === 'prepare') return ['plan'];
  if (workflow === 'extract') return ['extract'];
  requireAuthority(workflow === 'capture' && counter(audioChunks) && audioChunks <= 12 && typeof includeVision === 'boolean'
    && typeof analysisOnly === 'boolean' && (!analysisOnly || audioChunks > 0 || includeVision));
  const steps = Array(audioChunks).fill('capture_asr');
  if (includeVision) steps.push('vision');
  if (!analysisOnly) steps.push('memo');
  return steps;
}

function snapshot(scope, workspace, leaseGeneration, now, sources = scope.sourceVersions, retiredSource = false) {
  const inactive = scope.revoked || retiredSource || now < scope.registeredAtMs || now >= scope.expiresAtMs;
  return {
    ownerId: scope.ownerId, scopeDigest: scope.scopeDigest, epoch: scope.epoch,
    sourceRevision: scope.sourceRevision, cloudAi: !inactive && scope.cloudAi,
    sync: !inactive && scope.sync, share: !inactive && scope.share, deleted: inactive, observedAtMs: now, leaseGeneration,
    serverSequence: workspace.sequence, sourceVersions: sources,
  };
}

async function loadScope(tx, key, actor, scopeId) {
  requireAuthority(validId(scopeId));
  const scope = await tx.get(key('scopes', scopeId));
  requireAuthority(scope && scope.ownerId === actor.ownerId && scope.requesterId === actor.requesterId, 'authority_denied');
  // A device lane uses only scopes registered in that lane (Android scopes carry no deviceLane).
  const lane = deviceQuestionLanes[actor.role];
  if (lane) requireAuthority(scopeLane(scope) === lane, 'authority_denied');
  return scope;
}

async function loadRun(tx, key, scope, runId) {
  requireAuthority(validId(runId));
  const run = await tx.get(key('runs', runId));
  requireAuthority(run && run.scopeId === scope.scopeId && run.requesterId === scope.requesterId, 'authority_denied');
  return run;
}

function readTime(clock) {
  const now = clock();
  requireAuthority(counter(now), 'invalid_clock');
  return now;
}

function liveScope(scope, now) {
  requireAuthority(!scope.revoked, 'stale_authority');
  requireAuthority(now >= scope.registeredAtMs && now < scope.expiresAtMs, 'expired');
}

async function currentSources(tx, key, versions) {
  return Promise.all(versions.map((version) => tx.get(key('sources', version.sourceId))));
}

async function scopeSources(tx, key, scope) {
  const canonicalSources = await currentSources(tx, key, scope.sourceVersions);
  if (scope.textInputSha256 !== undefined) return deviceQuestionSources(tx, key, scope, canonicalSources);
  if (!scope.windowsQuestion) return canonicalSources;
  const requester = { ...scope.windowsQuestion, role: 'requester', requesterId: scope.requesterId };
  return Promise.all(scope.sourceVersions.map(async (version, index) => {
    const shared = canonicalSources[index];
    if (shared && !versionsCurrent([shared], [version])) return shared;
    const local = await tx.get(key('windowsQuestionSources', version.sourceId));
    return local && windowsQuestionActor(local, requester) ? local : null;
  }));
}

// A device typed question reads originals kept only on the device. Its approved grant records the exact
// versions the requester bound, and the server treats them as current unless a shared record for the same
// source says otherwise. Unlike a Windows question's local source head, this is not independent evidence of
// freshness: the server trusts the requester's grant, and the device rechecks each original before every
// dispatch and before it shows or restores an answer.
async function deviceQuestionSources(tx, key, scope, shared) {
  if (scope.sourceVersions.length === 0) return shared;
  const lane = scopeLane(scope);
  requireAuthority(lane, 'authority_denied');
  const grant = await tx.get(key(lane.grants, scope.scopeId));
  const bound = grant?.requesterId === scope.requesterId && grant.textInputSha256 === scope.textInputSha256
    && canonical(grant.sourceVersions ?? null) === canonical(scope.sourceVersions);
  return scope.sourceVersions.map((version, index) => shared[index] ?? (bound ? { version, deleted: false } : null));
}

function versionsCurrent(records, expected) {
  return records.every((source, index) => source && !source.deleted
    && canonical(source.version) === canonical(expected[index]));
}

function requireCurrentVersions(records, expected) {
  requireAuthority(versionsCurrent(records, expected), 'stale_authority');
}

async function recordSource(tx, key, input) {
  const [version] = sourceVersions([input.source]);
  const { expectedRowRevision, deleted } = input;
  requireAuthority(counter(expectedRowRevision) && typeof deleted === 'boolean'
    && version.rowRevision === expectedRowRevision + 1 && version.contentRevision > 0);
  const workspace = await tx.get(key());
  const sourceKey = key('sources', version.sourceId);
  const previous = await tx.get(sourceKey);
  if (previous && previous.deleted === deleted && canonical(previous.version) === canonical(version)) {
    return { serverSequence: workspace.sequence };
  }
  requireAuthority((previous?.version.rowRevision ?? 0) === expectedRowRevision && !previous?.deleted, 'source_conflict');
  if (previous) {
    requireAuthority(version.contentRevision >= previous.version.contentRevision
      && (version.contentRevision > previous.version.contentRevision || version.contentDigest === previous.version.contentDigest)
      && version.tombstoneGeneration >= previous.version.tombstoneGeneration
      && (version.accessEpoch ?? 0) >= (previous.version.accessEpoch ?? 0)
      && (version.judgmentRevision ?? 0) >= (previous.version.judgmentRevision ?? 0)
      && (previous.version.accessEpoch === undefined || version.accessEpoch !== undefined)
      && (previous.version.judgmentRevision === undefined || version.judgmentRevision !== undefined)
      && (!deleted || version.tombstoneGeneration > previous.version.tombstoneGeneration), 'source_conflict');
  }
  const sequence = (workspace?.sequence ?? 0) + 1;
  requireAuthority(counter(sequence));
  tx.set(key(), { sequence });
  tx.set(sourceKey, { version, deleted });
  return { serverSequence: sequence };
}

async function registerScope(tx, key, actor, command, workspace, now, policies) {
  const { scopeId, scopeDigest, sourceRevision, cloudAi, sync, share, policyIds, pttAudio, textInputSha256,
    captureMediaSha256 } = command;
  requireAuthority(validId(scopeId) && digest(scopeDigest) && counter(sourceRevision) && sourceRevision > 0);
  requireAuthority([cloudAi, sync, share].every((value) => typeof value === 'boolean'));
  requireAuthority(Array.isArray(policyIds) && policyIds.length <= 8 && policyIds.every((id) => policies.has(id)));
  if (pttAudio !== undefined) requireAuthority(validPttAudioManifest(pttAudio));
  // Only an approved device text question carries its input digest into the scope.
  const lane = deviceQuestionLanes[actor.role];
  if (textInputSha256 !== undefined) {
    requireAuthority(lane && pttAudio === undefined && digest(textInputSha256), 'authority_denied');
  }
  if (captureMediaSha256 !== undefined) requireAuthority(['android_requester','ios_requester'].includes(lane?.role)
    && pttAudio === undefined && textInputSha256 === undefined && digest(captureMediaSha256), 'authority_denied');
  const question = await tx.get(key('windowsQuestionScopes', scopeId));
  const questionLane = question || policyIds.some((id) => policies.get(id).windowsQuestion === true);
  const registration = {
    ...(questionLane ? { windowsQuestion: { requesterSessionId: actor.requesterSessionId, generation: actor.generation } } : {}),
    ...(pttAudio === undefined ? {} : { pttAudio: {
      mediaSha256: hash(pttAudio), audioMs: pttAudio.audioSegments[0].endMs - pttAudio.audioSegments[0].startMs,
    } }),
    ...(textInputSha256 === undefined ? {} : { textInputSha256 }),
    ...(captureMediaSha256 === undefined ? {} : { captureMediaSha256 }),
    // Android scopes keep their original shape; the other device lanes name themselves.
    ...(lane && lane.role !== 'android_requester' ? { deviceLane: lane.platform } : {}),
    scopeId, ownerId: actor.ownerId, requesterId: actor.requesterId, scopeDigest, sourceRevision,
    sourceVersions: sourceVersions(command.sourceVersions), cloudAi, sync, share,
    policyIds: [...new Set(policyIds)].sort(),
  };
  const existing = await tx.get(key('scopes', scopeId));
  if (questionLane) {
    requireAuthority(boundQuestionScope(question, actor, registration, policies)
      && question.deadlineMs > now && pttAudio === undefined, 'authority_denied');
  }
  const sources = await scopeSources(tx, key, registration);
  requireCurrentVersions(sources, registration.sourceVersions);
  if (existing) {
    requireAuthority(existing.requesterId === actor.requesterId, 'authority_denied');
    requireAuthority(existing.registrationHash === hash(registration), 'scope_conflict');
    liveScope(existing, now);
    return snapshot(existing, workspace, 0, now);
  }
  const sequence = (workspace?.sequence ?? 0) + 1;
  requireAuthority(counter(sequence) && counter(now + DAY_MS), 'invalid_clock');
  const scope = { ...registration, registrationHash: hash(registration), registeredAtMs: now,
    expiresAtMs: now + DAY_MS, epoch: 1, revoked: false };
  tx.set(key(), { sequence });
  tx.set(key('scopes', scopeId), scope);
  return snapshot(scope, { sequence }, 0, now);
}

function captureMembers(values) {
  requireAuthority(Array.isArray(values) && values.length <= 15, 'invalid_capture_manifest');
  const ids = new Set();
  return values.map((value) => {
    const { memberId, kind, durationMs, sha256 } = value ?? {};
    requireAuthority(validId(memberId) && !ids.has(memberId) && digest(sha256), 'invalid_capture_manifest');
    requireAuthority(kind === 'audio_chunk' || kind === 'image', 'invalid_capture_manifest');
    ids.add(memberId);
    if (kind === 'image') {
      requireAuthority(durationMs === undefined, 'invalid_capture_manifest');
      return { memberId, kind, sha256 };
    }
    requireAuthority(counter(durationMs) && durationMs > 0 && durationMs <= 10_000, 'invalid_capture_manifest');
    return { memberId, kind, sha256, durationMs };
  });
}

async function registerCaptureGrant(tx, key, scope, input, clock, policies) {
  const { contextSetId, grantId, policyId, attempts } = input;
  requireAuthority(validId(contextSetId) && validId(grantId) && validId(policyId)
    && counter(attempts) && attempts > 0 && attempts <= 14, 'invalid_capture_manifest');
  requireAuthority(scope.policyIds.some((id) => policies.get(id)?.capturePolicyId === policyId), 'policy_denied');
  const members = captureMembers(input.members);
  const audio = members.filter((member) => member.kind === 'audio_chunk');
  const images = members.filter((member) => member.kind === 'image');
  const audioMs = audio.reduce((total, member) => total + member.durationMs, 0);
  requireAuthority(audio.length <= 12 && audioMs <= 120_000 && images.length <= 3, 'invalid_capture_manifest');
  const contextKey = key('capture_contexts', contextSetId);
  const grantKey = key('capture_grants', grantId);
  const existing = await tx.get(contextKey);
  const previousGrant = await tx.get(grantKey);
  const now = readTime(clock);
  liveScope(scope, now);
  requireAuthority(scope.cloudAi, 'authority_denied');
  const identity = hash([scope.scopeId, scope.requesterId, grantId, contextSetId, policyId, attempts, members]);
  if (existing || previousGrant) {
    requireAuthority(existing?.identity === identity && previousGrant?.identity === identity, 'capture_grant_conflict');
    requireAuthority(now < previousGrant.publicGrant.expiresAtMs, 'expired');
    return previousGrant.publicGrant;
  }
  const publicGrant = { grantId, contextSetId, policyId, attempts, issuedAtMs: now, expiresAtMs: Math.min(now + CAPTURE_MS, scope.expiresAtMs),
    audioMs, audioChunks: audio.length, images: images.length };
  tx.set(contextKey, { identity });
  tx.set(grantKey, { scopeId: scope.scopeId, requesterId: scope.requesterId, publicGrant, audio, images, identity });
  return publicGrant;
}

function captureManifestMembers(manifest, contextSetId) {
  const mismatch = 'capture_binding_mismatch';
  const { contextRef, clockDomain, acquisitionStartMs, acquisitionEndMs, audioSegments, frames } = manifest ?? {};
  requireAuthority(manifest && Object.keys(manifest).length === 6 && contextRef === contextSetId && validId(clockDomain)
    && counter(acquisitionStartMs) && counter(acquisitionEndMs) && acquisitionStartMs < acquisitionEndMs
    && acquisitionEndMs - acquisitionStartMs <= 120_000 && Array.isArray(audioSegments) && audioSegments.length <= 1
    && Array.isArray(frames) && frames.length <= 3, mismatch);
  const audio = audioSegments.map((segment) => {
    const { id, sha256, mimeType, startMs, endMs, serializedBytes } = segment ?? {};
    requireAuthority(segment && Object.keys(segment).length === 6 && typeof mimeType === 'string'
      && ['audio/wav', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/flac', 'audio/webm'].includes(mimeType)
      && counter(startMs) && counter(endMs) && acquisitionStartMs <= startMs && endMs <= acquisitionEndMs
      && counter(serializedBytes) && serializedBytes > 0 && serializedBytes <= 10 * 1024 * 1024, mismatch);
    return { memberId: id, kind: 'audio_chunk', sha256, durationMs: endMs - startMs };
  });
  const images = frames.map((frame) => {
    const { id, sha256, mimeType, acquiredStartMs, acquiredEndMs, serializedBytes } = frame ?? {};
    requireAuthority(frame && Object.keys(frame).length === 6 && ['image/jpeg', 'image/png'].includes(mimeType)
      && counter(acquiredStartMs) && counter(acquiredEndMs) && acquisitionStartMs <= acquiredStartMs
      && acquiredStartMs <= acquiredEndMs && acquiredEndMs < acquisitionEndMs
      && counter(serializedBytes) && serializedBytes > 0 && serializedBytes <= 10 * 1024 * 1024, mismatch);
    return { memberId: id, kind: 'image', sha256 };
  });
  return captureMembers([...audio, ...images]);
}

async function checkCaptureInput(tx, key, scope, run, command, now) {
  // A device typed question repeats its granted input digest on every model step, as voice repeats its audio.
  requireAuthority(command.textInputSha256 === scope.textInputSha256, 'capture_binding_mismatch');
  if (run.workflow !== 'capture') {
    requireAuthority(command.capture === undefined);
    if (run.workflow === 'ptt_goal' && command.binding.stepIndex === 0) {
      requireAuthority(scope.pttAudio && command.mediaSha256 === scope.pttAudio.mediaSha256, 'capture_binding_mismatch');
    } else {
      requireAuthority(command.mediaSha256 === undefined);
    }
    return run.expiresAtMs;
  }
  requireAuthority(command.mediaSha256 === undefined, 'capture_binding_mismatch');
  const grant = await tx.get(key('capture_grants', run.grantId));
  requireAuthority(grant && grant.scopeId === run.scopeId && grant.requesterId === run.requesterId, 'authority_denied');
  requireAuthority(now >= grant.publicGrant.issuedAtMs && now < grant.publicGrant.expiresAtMs, 'expired');
  const task = run.steps[command.binding.stepIndex];
  if (task === 'memo') {
    requireAuthority(command.capture === undefined, 'capture_binding_mismatch');
  } else {
    const expected = task === 'capture_asr' ? [grant.audio[command.binding.stepIndex]] : grant.images;
    const { grantId, mediaSha256, members, manifest } = command.capture ?? {};
    requireAuthority(grantId === run.grantId && digest(mediaSha256) && Array.isArray(members), 'capture_binding_mismatch');
    const approved = canonical(expected);
    requireAuthority(canonical(captureMembers(members)) === approved
      && canonical(captureManifestMembers(manifest, grant.publicGrant.contextSetId)) === approved
      && hash(manifest) === mediaSha256, 'capture_binding_mismatch');
  }
  return grant.publicGrant.expiresAtMs;
}

async function requirePriorStep(tx, key, run, stepIndex) {
  if (stepIndex === 0) return;
  const prior = await tx.get(key('steps', [run.runId, stepIndex - 1]));
  requireAuthority(prior, 'step_not_ready');
  const reservation = await tx.get(key('reservations', [run.runId, prior.reservationId]));
  requireAuthority(reservation?.status === 'reconciled', 'step_not_ready');
  return reservation;
}

async function runHasUnsettledEffects(tx, key, run) {
  const steps = await Promise.all(run.steps.map(async (_, index) => {
    const step = await tx.get(key('steps', [run.runId, index]));
    const measurement = await tx.get(key('measurements', [run.runId, index]));
    const reservation = step ? await tx.get(key('reservations', [run.runId, step.reservationId])) : null;
    return (measurement && measurement.confirmedAtMs === undefined)
      || (step && (!reservation || ['claimed', 'unknown_consumption'].includes(reservation.status)));
  }));
  return steps.some(Boolean);
}

// Every model step a device typed run measured or reserved has a reconciled reservation, and at least
// one did. Before the run's deadline this alone does not say whether the run is finished: a run that stopped
// before measuring its explanation looks the same, so only the device's settle_question, sent after Core saved
// an answer that needs no further model step, completes it. From the deadline no step can open, so the
// read-only completed snapshot also accepts such a run.
async function settledTypedQuestion(tx, key, scope, run) {
  if (run.workflow !== 'text_goal' || scope.textInputSha256 === undefined) return false;
  // Earlier iOS text questions may have no source binding; preserve their settlement.
  if (scope.sourceVersions.length === 0 && scopeLane(scope)?.textSources === 'required') return false;
  let reconciled = 0;
  for (const index of run.steps.keys()) {
    const step = await tx.get(key('steps', [run.runId, index]));
    const measurement = await tx.get(key('measurements', [run.runId, index]));
    if (!step) {
      if (measurement) return false;
      continue;
    }
    const reservation = await tx.get(key('reservations', [run.runId, step.reservationId]));
    const knownHybridCloud = scopeLane(scope)?.role === 'android_requester'
      && reservation?.hybridResultSource === 'in_cloud' && reservation.status === 'unknown_consumption'
      && reservation.attempts === 2 && reservation.cloudAttempts === 1
      && reservation.outcome?.observedLocal === 0 && reservation.outcome.observedCloud === 1
      && reservation.outcome.verifiedUnused === 0 && reservation.outcome.verifiedUnusedCloud === 0;
    if (reservation?.status !== 'reconciled' && !knownHybridCloud) return false;
    reconciled += 1;
  }
  return reconciled > 0;
}

async function acquireLease(tx, key, scope, command, clock, explicitRequest) {
  const { goalId, runId, requestKey, scopeId, deadlineMs, workflow, grantId } = command;
  requireAuthority([goalId, runId, requestKey].every((value) => validId(value)) && counter(deadlineMs));
  const steps = stepsFor(command);
  if (workflow === 'ptt_goal') requireAuthority(scope.pttAudio, 'authority_denied');
  if (scope.textInputSha256 !== undefined) requireAuthority(workflow === 'text_goal', 'authority_denied');
  const goal = await tx.get(key('goals', goalId));
  const activeRun = goal ? await tx.get(key('runs', goal.runId)) : null;
  const priorRun = await tx.get(key('runs', runId));
  const previous = await tx.get(key('requests', requestKey));
  requireAuthority(workflow === 'capture' ? validId(grantId) : grantId === undefined);
  const grantKey = grantId === undefined ? null : key('capture_grants', grantId);
  const grant = grantKey ? await tx.get(grantKey) : null;
  const unsettled = goal && (!activeRun || await runHasUnsettledEffects(tx, key, activeRun));
  const sources = await scopeSources(tx, key, scope);
  requireCurrentVersions(sources, scope.sourceVersions);
  if (grantKey) {
    requireAuthority(grant && grant.scopeId === scopeId && grant.requesterId === scope.requesterId, 'authority_denied');
    requireAuthority(grant.audio.length === (command.audioChunks ?? 0)
      && (grant.images.length > 0) === (command.includeVision ?? false), 'capture_binding_mismatch');
  }
  const now = readTime(clock);
  liveScope(scope, now);
  requireAuthority(scope.cloudAi, 'authority_denied');
  const identity = hash([goalId, runId, scopeId, requestKey, scope.requesterId, deadlineMs, workflow, steps, grantId ?? null]);
  if (previous) {
    requireAuthority(previous.identity === identity, 'request_conflict');
    requireAuthority(now < previous.lease.expiresAtMs, 'expired');
    return previous.lease;
  }
  requireAuthority(!priorRun, 'request_conflict');
  requireAuthority(!scope.runId, 'scope_conflict');
  if (goal) {
    requireAuthority(now >= goal.expiresAtMs || activeRun?.complete === true, 'lease_conflict');
    requireAuthority(!unsettled, 'unresolved_run');
    requireAuthority(explicitRequest, 'explicit_request_required');
  }
  requireAuthority(!grant?.runId, 'capture_grant_conflict');
  const expiresAtMs = Math.min(deadlineMs, scope.expiresAtMs, grant?.publicGrant.expiresAtMs ?? deadlineMs);
  requireAuthority(now < expiresAtMs, 'expired');
  const generation = (goal?.generation ?? 0) + 1;
  requireAuthority(counter(generation), 'invalid_generation');
  const lease = { runId, generation, expiresAtMs, deadlineMs };
  const run = { ...lease, goalId, scopeId, requesterId: scope.requesterId, requestKey, workflow, steps,
    charged: 0, cloudCharged: 0, chargedByTask: {},
    ...(grant ? { grantId, capturePolicyId: grant.publicGrant.policyId, maxAttempts: grant.publicGrant.attempts } : {}) };
  if (grantKey) tx.set(grantKey, { ...grant, runId });
  tx.set(key('goals', goalId), { runId, generation, expiresAtMs });
  tx.set(key('runs', runId), run);
  tx.set(key('scopes', scopeId), { ...scope, runId });
  tx.set(key('requests', requestKey), { identity, lease });
  return lease;
}

// The iOS and web clients write an absent PTT query as queryDigest: null in every binding (the
// Android client omits the key). Their scopes name a deviceLane; only those accept the null.
const nullQuery = (scope) => scope.deviceLane !== undefined;

function validateBinding(binding, acceptNullQuery = false) {
  const ids = ['workspaceId', 'scopeId', 'requestKey', 'requesterId', 'runId'];
  const revisions = ['stepIndex', 'leaseGeneration', 'epoch', 'sourceRevision', 'serverSequence', 'deadlineMs'];
  const digests = ['scopeDigest', 'policyDigest', 'payloadSha256'];
  const fields = [...ids, ...revisions, ...digests, 'effectId'];
  if (binding && Object.hasOwn(binding, 'queryDigest')) {
    requireAuthority(digest(binding.queryDigest) || (acceptNullQuery && binding.queryDigest === null));
    fields.push('queryDigest');
  }
  requireAuthority(binding && Object.keys(binding).length === fields.length
    && fields.every((field) => Object.hasOwn(binding, field))
    && ids.every((field) => validId(binding[field])) && revisions.every((field) => counter(binding[field]))
    && digests.every((field) => digest(binding[field])) && validId(binding.effectId, 149)
    && binding.stepIndex <= 65_535);
}

async function requireCurrentRun(tx, key, run) {
  const goal = await tx.get(key('goals', run.goalId));
  requireAuthority(goal?.runId === run.runId && goal.generation === run.generation, 'stale_lease');
}

function requireRunBinding(binding, scope, run, workspaceId) {
  requireAuthority(binding.requesterId === scope.requesterId && binding.workspaceId === workspaceId && binding.scopeId === scope.scopeId, 'authority_denied');
  requireAuthority(binding.requestKey === run.requestKey && binding.deadlineMs === run.deadlineMs
    && binding.leaseGeneration === run.generation, 'stale_authority');
}

function requirePttQuery(binding, run, acceptNullQuery = false) {
  if (run.workflow === 'ptt_goal' && binding.stepIndex > 0) {
    requireAuthority(run.pttQuery && !run.pttQuery.retired && binding.queryDigest === run.pttQuery.digest, 'stale_query');
  } else {
    requireAuthority(binding.queryDigest === undefined || (acceptNullQuery && binding.queryDigest === null));
  }
}

async function registerPttQuery(tx, key, scope, workspace, command, clock) {
  const { runId, leaseGeneration, serverSequence, priorQueryDigest, queryDigest, withhold = false } = command;
  requireAuthority(digest(queryDigest) && (priorQueryDigest === null || digest(priorQueryDigest))
    && counter(leaseGeneration) && counter(serverSequence) && typeof withhold === 'boolean');
  const run = await loadRun(tx, key, scope, runId);
  requireAuthority(run.workflow === 'ptt_goal' && run.generation === leaseGeneration, 'stale_lease');
  await requireCurrentRun(tx, key, run);
  await requireCurrentVersions(await scopeSources(tx, key, scope), scope.sourceVersions);
  const asr = await requirePriorStep(tx, key, run, 1);
  requireAuthority(asr.task === 'ptt_asr' && (asr.outcome?.observedLocal ?? 0) + (asr.outcome?.observedCloud ?? 0) > 0, 'step_not_ready');
  const planReservation = await tx.get(key('steps', [runId, 1]));
  const planMeasurement = await tx.get(key('measurements', [runId, 1]));
  const now = readTime(clock);
  liveScope(scope, now);
  requireAuthority(scope.cloudAi, 'authority_denied');
  requireAuthority(now < run.expiresAtMs && now < run.deadlineMs, 'expired');
  const old = run.pttQuery;
  if (old?.retired) {
    requireAuthority(priorQueryDigest === old.digest && queryDigest === old.replacementDigest, 'stale_query');
    return { queryDigest, queryGeneration: old.generation, serverSequence: workspace.sequence, withheld: true };
  }
  if (old?.digest === queryDigest) {
    return { queryDigest, queryGeneration: old.generation, serverSequence: workspace.sequence };
  }
  requireAuthority(!old || old.digest === priorQueryDigest, 'stale_query');
  requireAuthority(serverSequence === workspace.sequence, 'stale_sequence');
  const nextSequence = workspace.sequence + 1;
  requireAuthority(counter(nextSequence));

  if (withhold || planReservation || planMeasurement) {
    // The next SDK phase has started. Fence the old query and retain all
    // consumption rather than opening another plan attempt in this run.
    requireAuthority(old, 'step_conflict');
    tx.set(key('runs', runId), { ...run, pttQuery: { ...old, retired: true, replacementDigest: queryDigest } });
    tx.set(key(), { sequence: nextSequence });
    return { queryDigest, queryGeneration: old.generation, serverSequence: nextSequence, withheld: true };
  }

  const queryGeneration = (old?.generation ?? 0) + 1;
  requireAuthority(counter(queryGeneration));
  tx.set(key('runs', runId), { ...run, pttQuery: { digest: queryDigest, generation: queryGeneration } });
  tx.set(key(), { sequence: nextSequence });
  return { queryDigest, queryGeneration, serverSequence: nextSequence };
}

function requireFreshBinding(binding, versions, scope, workspace, now) {
  liveScope(scope, now);
  requireAuthority(scope.cloudAi, 'authority_denied');
  requireAuthority(binding.scopeDigest === scope.scopeDigest && binding.epoch === scope.epoch
    && binding.sourceRevision === scope.sourceRevision && binding.serverSequence === workspace.sequence
    && canonical(versions) === canonical(scope.sourceVersions), 'stale_authority');
}

function lookupPolicy(policies, policyId, scope, run, binding) {
  const policy = policies.get(policyId);
  requireAuthority(policy && scope.policyIds.includes(policyId) && policy.digest === binding.policyDigest
    && policy.workflow === run.workflow && policy.task === run.steps[binding.stepIndex]
    && (run.workflow !== 'capture' || run.capturePolicyId === policy.capturePolicyId), 'policy_denied');
  return policy;
}

function selectedHybridMode(policy, command) {
  if (policy.androidHybrid !== true) {
    requireAuthority(command.selectedMode === undefined, 'policy_denied');
    return null;
  }
  requireAuthority(['prefer_on_device', 'only_in_cloud'].includes(command.selectedMode), 'policy_denied');
  return command.selectedMode;
}

async function claimMeasurement(tx, key, scope, workspace, command, policies, clock, relay = false) {
  const { binding, idempotencyKey, policyId, effectSha256 } = command;
  validateBinding(binding, nullQuery(scope));
  requireAuthority(validId(idempotencyKey) && digest(effectSha256));
  const run = await loadRun(tx, key, scope, binding.runId);
  requireRunBinding(binding, scope, run, command.workspaceId);
  const policy = lookupPolicy(policies, policyId, scope, run, binding);
  requireAuthority(policy.countTokens === true && Boolean(policy.relay) === relay, 'policy_denied');
  const selectedMode = selectedHybridMode(policy, command);
  const versions = sourceVersions(command.sourceVersions);
  const identity = hash({ binding, versions, policyId, effectSha256, capture: command.capture ?? null, ...(command.mediaSha256 === undefined ? {} : { mediaSha256: command.mediaSha256 }),
    ...(command.textInputSha256 === undefined ? {} : { textInputSha256: command.textInputSha256 }),
    ...(selectedMode === null ? {} : { selectedMode }) });
  const mutationKey = key('mutations', ['measure', scope.requesterId, idempotencyKey]);
  const mutation = await tx.get(mutationKey);
  const measurementKey = key('measurements', [binding.runId, binding.stepIndex]);
  const measurement = await tx.get(measurementKey);
  if (mutation || measurement?.identity === identity) {
    requireAuthority((mutation ?? measurement).identity === identity, 'idempotency_conflict');
    if (!mutation) tx.set(mutationKey, { identity });
    return { dispatch: false, status: measurement?.localUnavailableAtMs !== undefined ? 'local_unavailable'
      : measurement?.confirmedAtMs === undefined ? 'unknown_consumption' : 'confirmed' };
  }
  requirePttQuery(binding, run, nullQuery(scope));
  const cloudSubset = measurement?.localUnavailableAtMs !== undefined && measurement.selectedMode === 'prefer_on_device'
    && selectedMode === 'only_in_cloud' && measurement.binding.effectId !== binding.effectId
    && canonical(inputBinding(measurement.binding)) === canonical(inputBinding(binding));
  requireAuthority(!measurement || cloudSubset, 'idempotency_conflict');
  requireAuthority(run.complete !== true, 'claim_closed');
  const records = await scopeSources(tx, key, scope);
  requireCurrentVersions(records, scope.sourceVersions);
  await requireCurrentRun(tx, key, run);
  await requirePriorStep(tx, key, run, binding.stepIndex);
  const captureExpiresAt = await checkCaptureInput(tx, key, scope, run, command, readTime(clock));
  const now = readTime(clock);
  requireFreshBinding(binding, versions, scope, workspace, now);
  const expiresAtMs = Math.min(now + PERMIT_MS, run.expiresAtMs, run.deadlineMs, captureExpiresAt);
  requireAuthority(now < expiresAtMs, 'expired');
  tx.set(measurementKey, { identity, binding, effectSha256,
    issuedAtMs: now, expiresAtMs, captureHash: hash(command.capture ?? null),
    ...(selectedMode === null ? {} : { selectedMode }) });
  tx.set(mutationKey, { identity });
  return { dispatch: true, status: 'claimed', expiresAtMs };
}

function inputBinding(binding) {
  const { effectId: _actionId, ...input } = binding;
  return input;
}

async function confirmMeasurement(tx, key, scope, evidence, clock) {
  const { binding, effectSha256, observedAtMs } = evidence;
  validateBinding(binding, nullQuery(scope));
  const run = await loadRun(tx, key, scope, binding.runId);
  requireRunBinding(binding, scope, run, evidence.workspaceId);
  const measurementKey = key('measurements', [run.runId, binding.stepIndex]);
  const existing = await tx.get(measurementKey);
  requireAuthority(existing && canonical(existing.binding) === canonical(binding)
    && existing.effectSha256 === effectSha256, 'binding_mismatch');
  const now = readTime(clock);
  requireAuthority(counter(observedAtMs) && observedAtMs >= existing.issuedAtMs
    && observedAtMs <= now && observedAtMs < existing.expiresAtMs, 'invalid_measurement');
  requireAuthority(existing.confirmedAtMs === undefined || existing.confirmedAtMs === observedAtMs, 'outcome_conflict');
  if (existing.confirmedAtMs === undefined) tx.set(measurementKey, { ...existing, confirmedAtMs: observedAtMs });
  return { status: 'confirmed' };
}

async function reserve(tx, key, scope, workspace, command, receiptId, policies, clock) {
  const { binding, idempotencyKey, coreReservationId, attempts, cloudAttempts, permitExpiresAtMs, policyId } = command;
  validateBinding(binding, nullQuery(scope));
  requireAuthority(validId(idempotencyKey) && validId(coreReservationId, 149) && validId(receiptId)
    && counter(permitExpiresAtMs));
  const run = await loadRun(tx, key, scope, binding.runId);
  requireRunBinding(binding, scope, run, command.workspaceId);
  const versions = sourceVersions(command.sourceVersions);
  const identity = hash({ binding, coreReservationId, attempts, cloudAttempts, permitExpiresAtMs, policyId, versions,
    capture: command.capture ?? null, ...(command.mediaSha256 === undefined ? {} : { mediaSha256: command.mediaSha256 }),
    ...(command.textInputSha256 === undefined ? {} : { textInputSha256: command.textInputSha256 }),
    ...(command.selectedMode === undefined ? {} : { selectedMode: command.selectedMode }) });
  const requestKey = key('mutations', ['reserve', scope.requesterId, idempotencyKey]);
  const previous = await tx.get(requestKey);
  const stepKey = key('steps', [binding.runId, binding.stepIndex]);
  const step = await tx.get(stepKey);
  const reservationKey = key('reservations', [binding.runId, coreReservationId]);
  const oldReservation = await tx.get(reservationKey);
  if (previous) {
    requireAuthority(previous.identity === identity, 'idempotency_conflict');
    return previous.permit;
  }

  requirePttQuery(binding, run, nullQuery(scope));
  requireAuthority(run.complete !== true, 'claim_closed');
  const records = await scopeSources(tx, key, scope);
  requireCurrentVersions(records, scope.sourceVersions);
  await requireCurrentRun(tx, key, run);
  const policy = lookupPolicy(policies, policyId, scope, run, binding);
  const selectedMode = selectedHybridMode(policy, command);
  requireAuthority(cloudAttempts === policy.cloudAttempts && (attempts === policy.attempts
    || (policy.androidHybrid === true && attempts === 1)), 'policy_denied');
  const measurement = policy.countTokens === true
    ? await tx.get(key('measurements', [run.runId, binding.stepIndex]))
    : null;
  requireAuthority(selectedMode === null || (measurement?.selectedMode === selectedMode
    && attempts === (selectedMode === 'prefer_on_device' ? 2 : 1)), 'policy_denied');
  requireAuthority(!step && !oldReservation, 'step_conflict');
  const limit = run.maxAttempts ?? goalLimits.get(run.workflow);
  requireAuthority(run.charged + attempts <= limit && run.cloudCharged + cloudAttempts <= limit, 'budget_exhausted');
  await requirePriorStep(tx, key, run, binding.stepIndex);
  const captureExpiresAt = await checkCaptureInput(tx, key, scope, run, command, readTime(clock));
  const now = readTime(clock);
  requireFreshBinding(binding, versions, scope, workspace, now);
  if (policy.countTokens === true) {
    requireAuthority(measurement?.confirmedAtMs !== undefined && now < measurement.expiresAtMs
      && canonical(inputBinding(measurement.binding)) === canonical(inputBinding(binding))
      && measurement.captureHash === hash(command.capture ?? null), 'measurement_required');
  }
  const alreadyCharged = run.chargedByTask[policy.task] ?? 0;
  requireAuthority(run.workflow !== 'capture' || alreadyCharged + attempts <= captureLimits[policy.task], 'budget_exhausted');
  const expiresAtMs = Math.min(now + PERMIT_MS, permitExpiresAtMs, run.expiresAtMs, run.deadlineMs, captureExpiresAt);
  requireAuthority(now < expiresAtMs, 'expired');

  const permit = { binding, ownerId: scope.ownerId, reservationId: coreReservationId, receiptId, issuedAtMs: now, expiresAtMs };
  tx.set(stepKey, { reservationId: coreReservationId });
  tx.set(reservationKey, {
    permit, policyId, relay: Boolean(policy.relay), attempts, cloudAttempts, task: policy.task, mediaSha256: command.capture?.mediaSha256 ?? command.mediaSha256 ?? null, status: 'reserved',
    ...(command.textInputSha256 === undefined ? {} : { textInputSha256: command.textInputSha256 }),
  });
  tx.set(key('runs', binding.runId), {
    ...run, charged: run.charged + attempts, cloudCharged: run.cloudCharged + cloudAttempts,
    chargedByTask: { ...run.chargedByTask, [policy.task]: alreadyCharged + attempts },
  });
  tx.set(requestKey, { identity, permit });
  return permit;
}

async function loadReservation(tx, key, scope, command) {
  const { runId, reservationId, receiptId } = command;
  requireAuthority(validId(reservationId, 149) && validId(receiptId));
  const run = await loadRun(tx, key, scope, runId);
  const reservationKey = key('reservations', [runId, reservationId]);
  const reservation = await tx.get(reservationKey);
  requireAuthority(reservation && reservation.permit.receiptId === receiptId, 'authority_denied');
  return { reservationKey, reservation, run };
}

async function rememberMutation(tx, key, scope, command, fields) {
  requireAuthority(validId(command.idempotencyKey));
  const mutationKey = key('mutations', [command.operation, scope.requesterId, command.idempotencyKey]);
  const identity = hash(fields);
  const previous = await tx.get(mutationKey);
  requireAuthority(!previous || previous.identity === identity, 'idempotency_conflict');
  return () => {
    if (!previous) tx.set(mutationKey, { identity });
  };
}

function reservationPolicy(policies, reservation, run) {
  const { binding } = reservation.permit;
  if (reservation.policyId) {
    const policy = policies.get(reservation.policyId);
    requireAuthority(policy?.digest === binding.policyDigest && policy.workflow === run.workflow && policy.task === reservation.task, 'policy_denied');
    return policy;
  }
  const matching = [...policies.values()].filter((policy) => policy.digest === binding.policyDigest
    && policy.workflow === run.workflow && policy.task === reservation.task);
  requireAuthority(matching.length === 1, 'policy_denied');
  return matching[0];
}

async function claimDispatch(tx, key, scope, workspace, command, policies, clock, relay = false) {
  const { reservationKey, reservation, run } = await loadReservation(tx, key, scope, command);
  const { permit, status } = reservation;
  requireAuthority(command.capture === undefined);
  const usesRelay = Boolean(reservationPolicy(policies, reservation, run).relay);
  requireAuthority(usesRelay === relay && (reservation.relay === undefined || reservation.relay === usesRelay), 'policy_denied');
  const { effectId, effectSha256, payloadSha256, policyDigest, mediaSha256 = null, textInputSha256 = null } = command;
  const saveMutation = await rememberMutation(tx, key, scope, command, [
    scope.scopeId, command.runId, command.reservationId, command.receiptId, effectId,
    effectSha256, payloadSha256, policyDigest, mediaSha256, ...(textInputSha256 === null ? [] : [textInputSha256]),
  ]);
  requireAuthority(validId(effectId, 149) && digest(effectSha256) && effectId !== permit.binding.effectId
    && payloadSha256 === permit.binding.payloadSha256 && policyDigest === permit.binding.policyDigest
    && mediaSha256 === reservation.mediaSha256 && textInputSha256 === (reservation.textInputSha256 ?? null), 'binding_mismatch');
  if (reservation.effect) {
    requireAuthority(reservation.effect.id === effectId && reservation.effect.sha256 === effectSha256, 'binding_mismatch');
    saveMutation();
    return { dispatch: false, status };
  }
  requirePttQuery(permit.binding, run, nullQuery(scope));
  requireAuthority(status === 'reserved', 'claim_closed');
  await requireCurrentRun(tx, key, run);
  const now = readTime(clock);
  liveScope(scope, now);
  requireAuthority(permit.binding.epoch === scope.epoch && permit.binding.serverSequence === workspace.sequence, 'stale_authority');
  requireAuthority(now >= permit.issuedAtMs && now < permit.expiresAtMs, 'expired');
  saveMutation();
  tx.set(reservationKey, { ...reservation, status: 'claimed', effect: { id: effectId, sha256: effectSha256 } });
  return { dispatch: true, status: 'claimed', expiresAtMs: permit.expiresAtMs };
}

async function release(tx, key, scope, command) {
  const { reservationKey, reservation, run } = await loadReservation(tx, key, scope, command);
  requireAuthority(['verified_unused', 'unknown_consumption'].includes(command.disposition));
  const saveMutation = await rememberMutation(tx, key, scope, command, [
    scope.scopeId, command.runId, command.reservationId, command.receiptId, command.disposition,
  ]);
  const unused = command.disposition === 'verified_unused' && !reservation.effect
    && ['reserved', 'unknown_consumption'].includes(reservation.status);
  saveMutation();
  if (!unused && ['verified_unused', 'unknown_consumption', 'reconciled'].includes(reservation.status)) {
    return { status: reservation.status, refunded: 0 };
  }
  const status = unused ? 'verified_unused' : 'unknown_consumption';
  if (unused) {
    tx.set(key('runs', command.runId), {
      ...run, charged: run.charged - reservation.attempts, cloudCharged: run.cloudCharged - reservation.cloudAttempts,
      chargedByTask: { ...run.chargedByTask, [reservation.task]: run.chargedByTask[reservation.task] - reservation.attempts },
    });
  }
  tx.set(reservationKey, { ...reservation, status });
  return { status, refunded: unused ? reservation.attempts : 0 };
}

async function reconcile(tx, key, scope, evidence, verifiedHybridSource = null) {
  const { reservationKey, reservation, run } = await loadReservation(tx, key, scope, evidence);
  const { effectId, effectSha256, observedLocal, observedCloud, verifiedUnused, verifiedUnusedCloud = 0 } = evidence;
  requireAuthority(reservation.effect && reservation.effect.id === effectId && reservation.effect.sha256 === effectSha256, 'binding_mismatch');
  const used = observedLocal + observedCloud;
  const totals = { observedLocal, observedCloud, verifiedUnused, verifiedUnusedCloud };
  requireAuthority(Object.values(totals).every(counter) && used + verifiedUnused <= reservation.attempts
    && observedCloud + verifiedUnusedCloud <= reservation.cloudAttempts
    && verifiedUnusedCloud <= verifiedUnused, 'invalid_outcome');
  const prior = reservation.outcome;
  if (prior) {
    if (canonical(prior) === canonical(totals)) {
      return { status: reservation.status, refunded: 0, replayed: true };
    }
    requireAuthority(reservation.status !== 'reconciled'
      && Object.entries(totals).every(([field, value]) => value >= prior[field]), 'outcome_conflict');
  }
  const status = used + verifiedUnused === reservation.attempts ? 'reconciled' : 'unknown_consumption';
  const refunded = verifiedUnused - (prior?.verifiedUnused ?? 0);
  const refundedCloud = verifiedUnusedCloud - (prior?.verifiedUnusedCloud ?? 0);
  tx.set(key('runs', evidence.runId), {
    ...run, charged: run.charged - refunded, cloudCharged: run.cloudCharged - refundedCloud,
    complete: status === 'reconciled' && reservation.permit.binding.stepIndex === run.steps.length - 1,
    chargedByTask: { ...run.chargedByTask, [reservation.task]: run.chargedByTask[reservation.task] - refunded },
  });
  tx.set(reservationKey, { ...reservation, status, outcome: totals,
    ...(verifiedHybridSource === null ? {} : { hybridResultSource: verifiedHybridSource }) });
  return { status, refunded, replayed: false };
}

export function workspacePaths(ownerId, workspaceId) {
  requireAuthority(validId(ownerId), 'authority_denied');
  requireAuthority(validId(workspaceId));
  const prefix = `authorities/${hash([ownerId, workspaceId])}`;
  return (collection, id) => collection ? `${prefix}/${collection}/${hash(id)}` : prefix;
}

function workspaceKey(actor, workspaceId) {
  requireAuthority(validId(actor?.requesterId) && (actor.workspaceId === undefined || actor.workspaceId === workspaceId), 'authority_denied');
  return workspacePaths(actor.ownerId, workspaceId);
}

const relayNonce = (value) => typeof value === 'string' && value.length === 43
  && !/[^A-Za-z0-9_-]/u.test(value);
const signerPath = (id) => 'relaySigners/' + hash(id);

async function relayPair(tx, key, actor) {
  requireAuthority(validId(actor.requesterSessionId), 'authority_denied');
  const pair = await tx.get(key('relayPairs', actor.requesterSessionId));
  requireAuthority(pair && !pair.revoked && pair.requesterId === actor.requesterId
    && pair.generation === actor.generation, 'authority_denied');
  return pair;
}

async function requireDeviceSession(tx, key, actor, lane, clock) {
  requireAuthority(lane && actor.role === lane.role && validId(actor.requesterSessionId), 'authority_denied');
  const record = await tx.get(key(lane.sessions, actor.requesterSessionId));
  requireAuthority(record?.revoked === false && record.requesterId === actor.requesterId && record.generation === actor.generation,
    'authority_denied');
  // An iOS debug session ends at expiresAtMs (Android and web sessions carry none).
  if (record.expiresAtMs !== undefined) requireAuthority(readTime(clock) < record.expiresAtMs, 'authority_denied');
}

// A voice question binds its original recording and three ptt_goal policies. A text question binds
// the digest of its typed input, the consented originals it may read and the two text_goal policies;
// it never carries original audio. On Android and the web a text question without an original has
// nothing to ground; iOS also retains compatibility with earlier unbound text requests.
// Device media analysis reuses the bounded Capture job and enrolled device proof.
// It cannot borrow a question grant: its selected immutable members and task policies
// are fixed in a separate fresh run before the normal scope/lease/claim sequence.
function deviceCaptureBinding(lane, actor, command, catalog) {
  requireAuthority(['android_requester','ios_requester'].includes(lane.role), 'authority_denied');
  const {runId, scopeId, scopeDigest, deadlineMs, policyIds, media} = command;
  requireAuthority(validId(runId) && scopeId === runId && digest(scopeDigest) && counter(deadlineMs)
    && command.textInputSha256 === undefined && command.pttAudioSha256 === undefined
    && command.sourceVersions === undefined, 'authority_denied');
  requireAuthority(media && Array.isArray(media.audioSegments) && media.audioSegments.length <= 12
    && Array.isArray(media.frames) && media.frames.length <= 3, 'invalid_capture_manifest');
  // The existing input validator checks a single SDK segment. Apply it to each
  // selected chunk and to the selected frames without broadening that wire.
  const members = captureMembers([
    ...media.audioSegments.flatMap(segment => captureManifestMembers({...media,audioSegments:[segment],frames:[]}, runId)),
    ...captureManifestMembers({...media,audioSegments:[]}, runId),
  ]);
  const audioChunks = members.filter(member => member.kind === 'audio_chunk').length;
  const includeVision = members.some(member => member.kind === 'image');
  requireAuthority(members.length > 0, 'invalid_capture_manifest');
  const tasks = [...(audioChunks ? ['capture_asr'] : []), ...(includeVision ? ['vision'] : [])];
  requireAuthority(Array.isArray(policyIds) && policyIds.length === tasks.length
    && policyIds.every(id => validId(id)) && new Set(policyIds).size === policyIds.length, 'policy_denied');
  const orderedIds = [...policyIds].sort(), policies = orderedIds.map(id => catalog.get(id));
  const capturePolicyId = policies[0]?.capturePolicyId;
  requireAuthority(validId(capturePolicyId) && policies.every(policy => policy?.[lane.policyFlag] === true
    && policy.workflow === 'capture' && policy.capturePolicyId === capturePolicyId && tasks.includes(policy.task))
    && new Set(policies.map(policy => policy.task)).size === tasks.length
    && new Set(policies.map(policy => policy.digest)).size === tasks.length, 'policy_denied');
  return {ownerId:actor.ownerId,workspaceId:actor.workspaceId,requesterId:actor.requesterId,
    requesterSessionId:actor.requesterSessionId,generation:actor.generation,runId,scopeDigest,workflow:'capture',
    captureMediaSha256:hash(media),captureMembers:members,capturePolicyId,audioChunks,includeVision,analysisOnly:true,
    attempts:audioChunks+(includeVision ? 1 : 0),deadlineMs,
    policyIds:orderedIds,policyDigests:policies.map(policy => policy.digest)};
}

function deviceQuestionBinding(lane, actor, command, catalog) {
  if (command.operation === 'capture_scope_ready') return deviceCaptureBinding(lane, actor, command, catalog);
  const { runId, scopeId, scopeDigest, pttAudioSha256, textInputSha256, deadlineMs, policyIds } = command;
  const text = textInputSha256 !== undefined;
  const workflow = text ? 'text_goal' : 'ptt_goal';
  const tasks = text ? 2 : 3;
  const versions = text ? sourceVersions(command.sourceVersions) : [];
  const sourcesBound = lane.textSources === 'required' ? versions.length > 0 : lane.textSources === 'none' ? versions.length === 0 : true;
  requireAuthority(validId(runId) && scopeId === runId && digest(scopeDigest)
    && (text ? pttAudioSha256 === undefined && digest(textInputSha256) && sourcesBound
      : lane.voice && digest(pttAudioSha256) && command.sourceVersions === undefined)
    && counter(deadlineMs) && Array.isArray(policyIds) && policyIds.length === tasks && policyIds.every((id) => validId(id)));
  const orderedIds = [...policyIds].sort();
  const policies = orderedIds.map((id) => catalog.get(id));
  requireAuthority(policies.every((policy) => policy?.[lane.policyFlag] === true && policy.workflow === workflow)
    && new Set(policies.map((policy) => policy.task)).size === tasks
    && new Set(policies.map((policy) => policy.digest)).size === tasks, 'policy_denied');
  return { ownerId: actor.ownerId, workspaceId: actor.workspaceId, requesterId: actor.requesterId,
    requesterSessionId: actor.requesterSessionId, generation: actor.generation, runId, scopeDigest,
    ...(text ? { workflow, textInputSha256, sourceVersions: versions } : { pttAudioSha256 }),
    deadlineMs, policyIds: orderedIds, policyDigests: policies.map((policy) => policy.digest),
    ...(policies.some((policy) => policy.androidHybrid === true) ? { androidHybrid: true } : {}) };
}

async function requireDeviceQuestion(tx, key, lane, actor, command, catalog, clock) {
  await requireDeviceSession(tx, key, actor, lane, clock);
  const scopeId = command.scopeId ?? command.binding?.scopeId;
  requireAuthority(validId(scopeId), 'authority_denied');
  const grant = await tx.get(key(lane.grants, scopeId));
  requireAuthority(grant?.requesterId === actor.requesterId && grant.requesterSessionId === actor.requesterSessionId
    && grant.generation === actor.generation, 'authority_denied');
  if (command.operation !== 'release') {
    if (command.operation !== 'completed_question_snapshot') {
      requireAuthority(readTime(clock) < grant.deadlineMs, 'expired');
    }
    requireAuthority(grant.policyIds.every((id, index) => {
      const policy = catalog.get(id);
      return policy?.[lane.policyFlag] === true && policy.digest === grant.policyDigests[index];
    }), 'policy_denied');
  }
  const text = grant.textInputSha256 !== undefined;
  const capture = grant.workflow === 'capture';
  if (command.operation === 'register_scope') {
    // A text scope names exactly the originals its grant bound; a voice scope names none.
    const input = capture
      ? command.pttAudio === undefined && command.textInputSha256 === undefined
        && command.captureMediaSha256 === grant.captureMediaSha256
        && Array.isArray(command.sourceVersions) && command.sourceVersions.length === 0
      : command.captureMediaSha256 === undefined && (text
      ? command.pttAudio === undefined && command.textInputSha256 === grant.textInputSha256
        && canonical(sourceVersions(command.sourceVersions)) === canonical(grant.sourceVersions ?? null)
      : command.textInputSha256 === undefined && validPttAudioManifest(command.pttAudio)
        && hash(command.pttAudio) === grant.pttAudioSha256
        && Array.isArray(command.sourceVersions) && command.sourceVersions.length === 0);
    requireAuthority(actor.explicitRequest && command.scopeDigest === grant.scopeDigest && command.cloudAi === true
      && command.sync === false && command.share === false && command.sourceRevision === 1
      && Array.isArray(command.policyIds) && canonical([...command.policyIds].sort()) === canonical(grant.policyIds)
      && input, 'authority_denied');
  } else if (command.operation === 'acquire_lease') {
    requireAuthority(command.runId === scopeId && command.goalId === scopeId && command.requestKey === scopeId
      && command.workflow === (capture ? 'capture' : text ? 'text_goal' : 'ptt_goal')
      && (!capture || (command.grantId === scopeId && command.audioChunks === grant.audioChunks
        && command.includeVision === grant.includeVision && command.analysisOnly === true)) && command.deadlineMs === grant.deadlineMs, 'authority_denied');
  }
  return grant;
}

async function recordDeviceClaim(tx, key, lane, command, kind, decision, clock) {
  if (!decision.dispatch) return;
  const measuring = kind === 'measure_input';
  const { runId, effectId } = measuring ? command.binding : command;
  const effectPath = key(lane.effects, [runId, effectId]);
  requireAuthority(!await tx.get(effectPath), 'idempotency_conflict');
  const admittedAtMs = readTime(clock);
  requireAuthority(admittedAtMs < decision.expiresAtMs, 'expired');
  tx.set(effectPath, { kind, effectId, effectSha256: command.effectSha256,
    ...(command.selectedMode === undefined ? {} : { selectedMode: command.selectedMode }),
    ...(measuring ? { measurement: command.binding } : { reservationId: command.reservationId, receiptId: command.receiptId }),
    admittedAtMs, expiresAtMs: decision.expiresAtMs, deleteAfterMs: admittedAtMs + DAY_MS });
  recordQuestionEvent(tx, key, runId, 'claim', admittedAtMs, effectId);
}

async function inspectDeviceQuestionOutcome(tx, key, lane, actor, command, catalog, clock) {
  const grant = await requireDeviceQuestion(tx, key, lane, actor, command, catalog, clock);
  const { runId, scopeId, scopeDigest, effectId, effectSha256, receiptSha256 } = command;
  requireAuthority(runId === scopeId && scopeDigest === grant.scopeDigest && validId(effectId, 149)
    && digest(effectSha256) && digest(receiptSha256), 'binding_mismatch');
  const effectPath = key(lane.effects, [runId, effectId]);
  const effect = await tx.get(effectPath);
  const measuring = command.operation === 'question_verify_measurement';
  requireAuthority(effect?.kind === (measuring ? 'measure_input' : 'invoke_sdk') && effect.effectSha256 === effectSha256, 'binding_mismatch');
  const scope = await loadScope(tx, key, actor, scopeId);
  const run = await loadRun(tx, key, scope, runId);
  await requireCurrentRun(tx, key, run);
  const now = readTime(clock);
  liveScope(scope, now);
  const deadlineMs = Math.min(effect.expiresAtMs, grant.deadlineMs, run.expiresAtMs);
  requireAuthority(now >= effect.admittedAtMs && now < deadlineMs, 'expired');
  const binding = { kind: effect.kind, ownerId: actor.ownerId, requesterId: actor.requesterId,
    requesterSessionId: actor.requesterSessionId, generation: actor.generation, workspaceId: command.workspaceId,
    runId, scopeDigest, effectId, effectSha256, receiptSha256, admittedAtMs: effect.admittedAtMs, deadlineMs };
  if (actor.role === 'android_requester' && grant.androidHybrid === true) {
    const reservation = measuring ? null : await tx.get(key('reservations', [runId, effect.reservationId]));
    binding.androidHybridPlan = measuring
      ? [...catalog.values()].some((policy) => policy.digest === effect.measurement.policyDigest && policy.androidHybrid === true)
      : catalog.get(reservation?.policyId)?.androidHybrid === true;
    binding.androidHybridMode = measuring ? effect.selectedMode : reservation.attempts === 2 ? 'prefer_on_device' : 'only_in_cloud';
  }
  const bindingSha256 = hash(binding);
  if (effect.confirmed) requireAuthority(effect.confirmed === bindingSha256, 'outcome_conflict');
  return { binding: { ...binding, bindingSha256 }, effect, effectPath, scope, now };
}

function windowsQuestionActor(record, actor) {
  return actor.role === 'requester' && record.requesterId === actor.requesterId
    && record.requesterSessionId === actor.requesterSessionId && record.generation === actor.generation;
}

function questionLane(scope, catalog) {
  return Boolean(scope.windowsQuestion || scope.policyIds.some((id) => catalog?.get(id)?.windowsQuestion === true));
}

function questionPolicyDigests(policyIds, catalog) {
  return policyIds.map((id) => {
    const policy = catalog.get(id);
    return policy?.windowsQuestion === true ? policy.digest : null;
  });
}

function boundQuestionScope(grant, actor, scope, catalog) {
  return grant && !grant.revoked && scope.windowsQuestion && windowsQuestionActor(grant, actor)
    && grant.scopeDigest === scope.scopeDigest && scope.cloudAi && !scope.sync && !scope.share
    && canonical(grant.policyIds) === canonical(scope.policyIds)
    && canonical(grant.policyDigests) === canonical(questionPolicyDigests(scope.policyIds, catalog))
    && canonical(grant.sourceVersions) === canonical(scope.sourceVersions);
}

async function requireQuestionGrant(tx, key, actor, scope, catalog, clock) {
  if (!questionLane(scope, catalog)) return null;
  const grant = await tx.get(key('windowsQuestionScopes', scope.scopeId));
  requireAuthority(boundQuestionScope(grant, actor, scope, catalog), 'authority_denied');
  requireAuthority(readTime(clock) < grant.deadlineMs, 'expired');
  return grant;
}

function currentOrNewerLocal(head, version) {
  if (!head) return true;
  const prior = head.version;
  return !head.deleted && (canonical(prior) === canonical(version)
    || (version.rowRevision > prior.rowRevision && version.accessEpoch >= prior.accessEpoch
      && (version.contentRevision > prior.contentRevision
        || (version.contentRevision === prior.contentRevision && version.contentDigest === prior.contentDigest))));
}

function questionRevocationPath(key, actor, runId) {
  return key('windowsQuestionRevocations', [actor.requesterId, actor.requesterSessionId, actor.generation, runId]);
}

async function revokeWindowsQuestion(tx, key, actor, pair, command, clock) {
  const { scopeId, idempotencyKey } = command;
  requireAuthority(pair?.context === 'windows_runtime' && validId(scopeId) && validId(idempotencyKey), 'authority_denied');
  requireAuthority(Object.keys(command).length === 5, 'invalid_request');
  const revocationPath = questionRevocationPath(key, actor, scopeId);
  const grantPath = key('windowsQuestionScopes', scopeId);
  const scopePath = key('scopes', scopeId);
  const slotPath = key('relayMailbox', pair.companionSessionId);
  const [early, grant, scope, slot] = await Promise.all([revocationPath, grantPath, scopePath, slotPath].map((path) => tx.get(path)));
  requireAuthority((!grant || windowsQuestionActor(grant, actor))
    && (!scope || (grant && scope.requesterId === actor.requesterId && scope.windowsQuestion
      && scope.windowsQuestion.requesterSessionId === actor.requesterSessionId && scope.windowsQuestion.generation === actor.generation)),
  'authority_denied');

  const now = readTime(clock);
  requireAuthority(counter(now + DAY_MS), 'invalid_clock');
  if (grant && !grant.revoked) tx.set(grantPath, { ...grant, revoked: true });
  if (!grant && !early) tx.set(revocationPath, { deleteAfterMs: now + DAY_MS });
  if (scope && !scope.revoked) {
    requireAuthority(counter(scope.epoch + 1));
    // A local edit revokes this question without changing other scopes' workspace sequence.
    tx.set(scopePath, { ...scope, revoked: true, cloudAi: false, epoch: scope.epoch + 1 });
  }
  if (slot?.capability.runId === scopeId && slot.capability.requesterId === actor.requesterId
    && slot.capability.requesterSessionId === actor.requesterSessionId) tx.delete(slotPath);
  const admitted = !grant ? false : grant.admitted;
  return { revoked: true, admission: admitted === true ? 'admitted' : admitted === false ? 'none' : 'unknown' };
}

async function checkQuestionScope(tx, key, actor, command, clock, catalog) {
  const pair = await relayPair(tx, key, actor);
  requireAuthority(actor.role === 'requester' && pair.context === 'windows_runtime' && actor.workspaceId === command.workspaceId,
    'authority_denied');
  const versions = sourceVersions(command.sourceVersions);
  const policyIds = [...command.policyIds].sort();
  const selectedPolicies = policyIds.map((id) => catalog.get(id));
  requireAuthority(selectedPolicies.every((policy) => policy?.windowsQuestion === true)
    && new Set(selectedPolicies.map((policy) => policy.task)).size === 2, 'policy_denied');
  const policyDigests = selectedPolicies.map((policy) => policy.digest);
  requireAuthority(new Set(policyDigests).size === 2, 'policy_denied');
  const [version] = versions;
  const headPath = version ? key('windowsQuestionSources', version.sourceId) : null;
  const head = headPath ? await tx.get(headPath) : null;
  const shared = version ? await tx.get(key('sources', version.sourceId)) : null;
  requireAuthority(!head || windowsQuestionActor(head, actor), 'authority_denied');
  requireAuthority(currentOrNewerLocal(head, version) && (!shared || versionsCurrent([shared], [version])), 'stale_authority');
  const grantPath = key('windowsQuestionScopes', command.runId);
  const prior = await tx.get(grantPath);
  const earlyRevocation = await tx.get(questionRevocationPath(key, actor, command.runId));
  const scope = await tx.get(key('scopes', command.runId));
  const fingerprint = hash([actor.requesterId, actor.requesterSessionId, actor.generation, command.runId,
    command.scopeDigest, command.deadlineMs, versions, policyIds, policyDigests]);
  const now = readTime(clock);
  requireAuthority(command.deadlineMs > now && command.deadlineMs - now <= WINDOWS_QUESTION_MAX_MS, 'expired');
  requireAuthority(counter(now + DAY_MS), 'invalid_clock');
  requireAuthority(!earlyRevocation && !prior?.revoked, 'authority_denied');
  requireAuthority(prior ? prior.fingerprint === fingerprint
    : actor.explicitRequest === true && !scope, 'authority_denied');
  if (scope) {
    liveScope(scope, now);
    requireAuthority(boundQuestionScope(prior, actor, scope, catalog), 'authority_denied');
  }
  const { deleteAfterMs: _retention, ...headState } = head ?? {};
  return { grantPath, prior, fingerprint, versions, policyIds, policyDigests, headPath, head, now, sourceState: hash([headState, shared]) };
}

function questionResult(command) {
  return { verified: true, runId: command.runId, scopeDigest: command.scopeDigest,
    ...(command.effectId === undefined ? {} : { effectId: command.effectId }) };
}

async function inspectQuestionOutcome(tx, key, actor, command, clock, catalog) {
  const grant = await tx.get(key('windowsQuestionScopes', command.runId));
  requireAuthority(grant && windowsQuestionActor(grant, actor) && grant.scopeDigest === command.scopeDigest, 'authority_denied');
  const effectPath = key('windowsQuestionEffects', [command.runId, command.effectId]);
  const effect = await tx.get(effectPath);
  const measuring = command.operation === 'question_verify_measurement';
  const { capability } = effect ?? {};
  requireAuthority(effect && capability.kind === (measuring ? 'measure_input' : 'invoke_sdk')
    && effect.claimHash === hash({ ...command.claim, workspaceId: command.workspaceId })
    && capability.runId === command.runId && capability.effectId === command.effectId
    && capability.effectSha256 === command.effectSha256 && capability.scopeDigest === command.scopeDigest
    && capability.deadlineMs === grant.deadlineMs && capability.requestedMode === 'only_in_cloud'
    && capability.mediaSha256 === null, 'authority_denied');
  const relay = await readRelayAuthority(tx, key, actor, capability, catalog);
  requireAuthority(relay && relay.record.scopeId === command.runId && relay.record.mailboxPosted
    && counter(relay.record.mailboxExpiresAtMs)
    && counter(relay.record.usedAtMs) && counter(relay.record.mailboxAcceptedAtMs)
    && relay.record.usedAtMs >= capability.issuedAtMs && relay.record.usedAtMs < capability.expiresAtMs
    && relay.record.mailboxAcceptedAtMs >= relay.record.usedAtMs
    && relay.record.mailboxAcceptedAtMs < relay.record.mailboxExpiresAtMs
    && !relay.record.mailboxCancelled, 'authority_denied');
  const scope = await loadScope(tx, key, actor, command.runId);
  const run = await loadRun(tx, key, scope, command.runId);
  const now = readTime(clock);
  const deadlineMs = Math.min(grant.deadlineMs, relay.liveUntilMs, relay.record.mailboxExpiresAtMs,
    measuring ? capability.expiresAtMs : Number.MAX_SAFE_INTEGER);
  requireAuthority(now < deadlineMs, 'expired');
  requireAuthority(run.workflow === 'text_goal' && run.requestKey === command.runId && scope.cloudAi && !scope.sync && !scope.share
    && canonical(scope.sourceVersions) === canonical(grant.sourceVersions), 'authority_denied');
  const binding = {
    kind: capability.kind, ownerId: actor.ownerId, workspaceId: actor.workspaceId, requesterId: actor.requesterId,
    requesterSessionId: actor.requesterSessionId, generation: actor.generation, companionSessionId: capability.companionSessionId,
    runId: command.runId, scopeDigest: command.scopeDigest, effectId: command.effectId, effectSha256: command.effectSha256,
    receiptSha256: command.receiptSha256, nonce: capability.nonce, reservationId: capability.reservationId,
    authorizationId: capability.authorizationId, admittedAtMs: relay.record.usedAtMs,
    acceptedAtMs: relay.record.mailboxAcceptedAtMs, deadlineMs,
  };
  const bindingSha256 = hash(binding);
  if (effect.confirmed) requireAuthority(effect.confirmed === bindingSha256, 'outcome_conflict');
  return { binding: { ...binding, bindingSha256 }, effect, effectPath, scope, now };
}

async function issueRelay(tx, key, actor, command, request, catalog, clock) {
  const { keyId, nonce } = request;
  requireAuthority(actor.role === 'requester' && actor.workspaceId === command.workspaceId, 'authority_denied');
  requireAuthority(validId(keyId) && relayNonce(nonce));
  const signingKey = await tx.get(signerPath(keyId));
  requireAuthority(signingKey?.active === true, 'authority_denied');
  const pair = await relayPair(tx, key, actor);
  const workspace = await tx.get(key());
  const scope = await loadScope(tx, key, actor, command.scopeId ?? command.binding?.scopeId);
  const question = await requireQuestionGrant(tx, key, actor, scope, catalog, clock);
  const nonceKey = key('relayNonces', nonce);
  requireAuthority(!await tx.get(nonceKey), 'idempotency_conflict');
  requireAuthority(workspace && counter(workspace.sequence), 'authority_denied');

  const measuring = command.operation === 'claim_measurement';
  let result, binding, policy, mediaSha256;
  if (measuring) {
    binding = command.binding;
    policy = catalog.get(command.policyId);
    mediaSha256 = command.capture?.mediaSha256 ?? command.mediaSha256;
    result = await claimMeasurement(tx, key, scope, workspace, command, catalog, clock, true);
  } else {
    requireAuthority(command.operation === 'claim_dispatch');
    const { reservation, run } = await loadReservation(tx, key, scope, command);
    binding = reservation.permit.binding;
    mediaSha256 = reservation.mediaSha256;
    policy = reservationPolicy(catalog, reservation, run);
    result = await claimDispatch(tx, key, scope, workspace, command, catalog, clock, true);
  }
  if (!result.dispatch) return null;

  const now = readTime(clock);
  const capability = {
    version: 2, ownerId: actor.ownerId, workspaceId: command.workspaceId, requesterId: actor.requesterId,
    requesterSessionId: pair.requesterSessionId, origin: pair.origin, context: pair.context,
    companionOrigin: pair.companionOrigin, companionSessionId: pair.companionSessionId, keyId,
    runId: binding.runId, effectId: measuring ? binding.effectId : command.effectId, effectSha256: command.effectSha256,
    kind: measuring ? 'measure_input' : 'invoke_sdk',
    reservationId: measuring ? 'unreserved' : command.reservationId,
    authorizationId: measuring ? binding.effectId : command.receiptId,
    scopeDigest: binding.scopeDigest, sourceRevision: binding.sourceRevision, epoch: binding.epoch,
    leaseGeneration: binding.leaseGeneration, payloadSha256: binding.payloadSha256, policyDigest: binding.policyDigest,
    nonce, issuedAtMs: now, expiresAtMs: Math.min(result.expiresAtMs, now + PERMIT_MS, binding.deadlineMs),
    deadlineMs: binding.deadlineMs,
    surface: policy?.relay?.surface, sdkVersion: policy?.relay?.sdkVersion, transportId: policy?.relay?.transportId,
    requestedMode: policy?.relay?.requestedMode, modelProfileId: policy?.relay?.modelProfileId,
    modelConfigDigest: policy?.relay?.modelConfigDigest, modelProfileSha256: policy?.relay?.modelProfileSha256,
    ...(binding.queryDigest === undefined ? {} : { queryDigest: binding.queryDigest }),
    // The signature explicitly binds the absence of media on new capabilities.
    mediaSha256: mediaSha256 ?? null,
  };
  requireAuthority(validSignedFields(capability), 'policy_denied');
  if (question) {
    requireAuthority(windowsQuestionActor(question, actor) && capability.context === 'windows_runtime'
      && capability.runId === scope.scopeId && capability.deadlineMs === question.deadlineMs
      && capability.scopeDigest === question.scopeDigest, 'authority_denied');
    tx.set(key('windowsQuestionEffects', [capability.runId, capability.effectId]), { capability, claimHash: hash(command), deleteAfterMs: now + DAY_MS });
  }
  tx.set(nonceKey, {
    capabilityHash: hash(capability), scopeId: scope.scopeId, requesterSessionId: pair.requesterSessionId, requesterGeneration: pair.generation,
    companionGeneration: pair.companionGeneration, serverSequence: workspace.sequence,
    stepIndex: binding.stepIndex, usedAtMs: null, deleteAfterMs: now + DAY_MS,
  });
  return capability;
}

// The caller has checked the signature for a new capability, or loaded an
// already authenticated capability from the transaction's mailbox document.
async function readRelayAuthority(tx, key, actor, signed, catalog) {
  const { signature: _signature, ...fields } = signed;
  const { nonce, requesterId, requesterSessionId, scopeDigest, sourceRevision, epoch, keyId,
    runId, leaseGeneration, companionSessionId } = fields;
  const nonceKey = key('relayNonces', nonce);
  const record = await tx.get(nonceKey);
  if (actor.ownerId !== fields.ownerId || actor.workspaceId !== fields.workspaceId
    || (actor.requesterId !== undefined && actor.requesterId !== requesterId)
    || !record || record.capabilityHash !== hash(fields)) return null;
  const matches = actor.role === 'requester'
    ? actor.requesterSessionId === requesterSessionId && actor.generation === record.requesterGeneration
    : actor.role === 'companion' && actor.companionSessionId === companionSessionId && actor.generation === record.companionGeneration;
  if (!matches) return null;
  const signer = await tx.get(signerPath(keyId));
  const pair = await tx.get(key('relayPairs', requesterSessionId));
  if (signer?.active !== true || !pair || pair.revoked || pair.requesterId !== requesterId
    || pair.generation !== record.requesterGeneration || pair.companionGeneration !== record.companionGeneration
    || pair.companionSessionId !== companionSessionId) return null;
  const workspace = await tx.get(key());
  const scope = await loadScope(tx, key, { ownerId: actor.ownerId, requesterId }, record.scopeId);
  const run = await loadRun(tx, key, scope, runId);
  const goal = await tx.get(key('goals', run.goalId));
  if (goal?.runId !== runId || goal.generation !== leaseGeneration
    || record.serverSequence !== workspace?.sequence || scope.revoked || !scope.cloudAi
    || scope.scopeDigest !== scopeDigest || scope.sourceRevision !== sourceRevision || scope.epoch !== epoch) return null;
  let expiresAtMs = Math.min(run.expiresAtMs, scope.expiresAtMs);
  const question = questionLane(scope, catalog);
  let questionGrant;
  if (question) {
    questionGrant = await tx.get(key('windowsQuestionScopes', scope.scopeId));
    if (!boundQuestionScope(questionGrant, { ...pair, role: 'requester' }, scope, catalog) || runId !== scope.scopeId
      || !versionsCurrent(await scopeSources(tx, key, scope), scope.sourceVersions)) return null;
    expiresAtMs = Math.min(expiresAtMs, questionGrant.deadlineMs);
  }
  return { record, nonceKey, liveUntilMs: expiresAtMs, question, questionGrant };
}

export async function readRelayDispatch(tx, key, signed, binding, clock) {
  if (!binding || binding.record.usedAtMs !== null) return null;
  const { runId, effectId, effectSha256, authorizationId, reservationId, kind, issuedAtMs, expiresAtMs } = signed;
  const { record, liveUntilMs } = binding;
  if (kind === 'measure_input') {
    const measurement = await tx.get(key('measurements', [runId, record.stepIndex]));
    if (measurement?.effectSha256 !== effectSha256 || measurement.confirmedAtMs !== undefined) return null;
  } else {
    const reservation = await tx.get(key('reservations', [runId, reservationId]));
    if (reservation?.status !== 'claimed' || reservation.permit.receiptId !== authorizationId
      || reservation.effect.id !== effectId || reservation.effect.sha256 !== effectSha256) return null;
  }
  const now = readTime(clock);
  return now < issuedAtMs || now >= expiresAtMs || now >= liveUntilMs ? null : now;
}

async function consumeRelay(tx, key, actor, signed, clock, catalog) {
  if (actor.role !== 'companion') return false;
  const binding = await readRelayAuthority(tx, key, actor, signed, catalog);
  if (binding?.question || binding?.record.mailboxPosted === true || binding?.record.mailboxCancelled === true) return false;
  const now = await readRelayDispatch(tx, key, signed, binding, clock);
  if (now === null) return false;
  tx.set(binding.nonceKey, { ...binding.record, usedAtMs: now });
  return { dispatch: true, observedAtMs: now, nonce: signed.nonce };
}

// The HTTP layer must establish actor.ownerId and prove actor.requesterId before calling this port.
// Actor.explicitRequest is an attestation of a new user request from that layer, never a body field.
export function createAuthority({ store, policies, clock = Date.now, newId = randomUUID }) {
  const catalog = new Map(policies.map((policy) => {
    const { id, digest: policyDigest, attempts, cloudAttempts, task, workflow } = policy;
    requireAuthority(validId(id) && digest(policyDigest) && counter(attempts) && attempts > 0 && attempts <= 14
      && counter(cloudAttempts) && cloudAttempts <= attempts && goalLimits.has(workflow) && validId(task));
    if (policy.windowsQuestion === true) requireAuthority(workflow === 'text_goal' && ['plan', 'explain'].includes(task)
      && attempts === 1 && cloudAttempts === 1 && policy.countTokens === true && policy.relay?.requestedMode === 'only_in_cloud'
      && policy.relay?.transportId === 'chrome-document-companion-v1', 'policy_denied');
    // A device question policy belongs to exactly one lane.
    const lanes = Object.values(deviceQuestionLanes).filter((lane) => policy[lane.policyFlag] === true);
    requireAuthority(lanes.length <= 1, 'policy_denied');
    if (Object.hasOwn(policy, 'androidHybrid')) requireAuthority(policy.androidHybrid === true
      && lanes.length === 1 && lanes[0].role === 'android_requester' && workflow === 'text_goal' && task === 'plan'
      && attempts === 2 && cloudAttempts === 1 && policy.countTokens === true && !policy.relay, 'policy_denied');
    if (lanes.length === 1) requireAuthority(((lanes[0].voice && workflow === 'ptt_goal' && ['ptt_asr', 'plan', 'explain'].includes(task))
      || (workflow === 'text_goal' && ['plan', 'explain'].includes(task))
      || (['android_requester','ios_requester'].includes(lanes[0].role) && workflow === 'capture'
        && ['capture_asr', 'vision', 'memo'].includes(task) && validId(policy.capturePolicyId)))
      && attempts === (policy.androidHybrid === true ? 2 : 1) && cloudAttempts === 1
      && policy.countTokens === true && !policy.relay, 'policy_denied');
    return [id, structuredClone(policy)];
  }));
  requireAuthority(catalog.size === policies.length);
  const protectedDigests = new Set(policies.filter((policy) => policy.windowsQuestion === true).map((policy) => policy.digest));
  requireAuthority(policies.every((policy) => policy.windowsQuestion === true || !protectedDigests.has(policy.digest)), 'policy_denied');

  return {
    async execute(authenticated, input) {
      const actor = structuredClone(authenticated);
      const command = structuredClone(input);
      const key = workspaceKey(actor, command?.workspaceId);
      requireAuthority(!Object.hasOwn(command, 'ownerId'));
      // The iOS and web clients write an absent media or text input digest as null (Android omits it).
      if (deviceQuestionLanes[actor.role] && actor.role !== 'android_requester') {
        for (const field of ['mediaSha256', 'textInputSha256']) if (command[field] === null) delete command[field];
      }
      const receiptId = command.operation === 'reserve' ? newId() : undefined;
      return store.runTransaction(async (tx) => {
        const lane = deviceQuestionLanes[actor.role];
        requireAuthority(actor.role === undefined || actor.role === 'requester' || lane, 'authority_denied');
        if (lane) {
          await requireDeviceQuestion(tx, key, lane, actor, command, catalog, clock);
        } else if (command.operation === 'register_scope' && Array.isArray(command.policyIds)) {
          requireAuthority(!command.policyIds.some((id) => devicePolicyFlags.some((flag) => catalog.get(id)?.[flag] === true)),
            'authority_denied');
        }
        const pair = actor.role === 'requester' ? await relayPair(tx, key, actor) : null;
        if (command.operation === 'revoke' && command.windowsQuestion === true)
          return revokeWindowsQuestion(tx, key, actor, pair, command, clock);
        const workspace = await tx.get(key());
        if (command.operation === 'register_scope') return registerScope(tx, key, actor, command, workspace, readTime(clock), catalog);
        const scope = await loadScope(tx, key, actor, command.scopeId ?? command.binding?.scopeId);
        requireAuthority(workspace && counter(workspace.sequence), 'authority_denied');

        switch (command.operation) {
          case 'completed_question_snapshot':
          case 'snapshot': {
            const completed = command.operation === 'completed_question_snapshot';
            if (completed) requireAuthority(lane && command.runId === scope.scopeId
              && command.scopeDigest === scope.scopeDigest && Object.keys(command).length === 5, 'authority_denied');
            const run = command.runId === undefined ? null : await loadRun(tx, key, scope, command.runId);
            // A run is finished once complete, or for a device typed run once its deadline has passed (no step
            // can open any more) with every step it opened reconciled; this also covers a settle that never arrived.
            if (completed) requireAuthority(['ptt_goal', 'text_goal'].includes(run?.workflow) && (run.complete === true
              || (readTime(clock) >= run.deadlineMs && await settledTypedQuestion(tx, key, scope, run))), 'authority_denied');
            const records = await scopeSources(tx, key, scope);
            return snapshot(scope, workspace, run?.generation ?? 0, readTime(clock),
              records.filter(Boolean).map((source) => source.version), !versionsCurrent(records, scope.sourceVersions) || run?.pttQuery?.retired === true);
          }
          case 'acquire_lease': {
            const question = await requireQuestionGrant(tx, key, actor, scope, catalog, clock);
            if (question) requireAuthority(windowsQuestionActor(question, actor) && command.runId === scope.scopeId
              && command.requestKey === scope.scopeId && command.goalId === scope.scopeId && command.workflow === 'text_goal'
              && command.deadlineMs === question.deadlineMs, 'authority_denied');
            return acquireLease(tx, key, scope, command, clock, actor.explicitRequest === true);
          }
          case 'register_ptt_query':
            return registerPttQuery(tx, key, scope, workspace, command, clock);
          case 'settle_question': {
            // Core rendered a device typed answer without the remaining model step, from the originals it
            // read or because it read none. The device says so after saving the answer; the run then opens no
            // further step and its read-only completed snapshot becomes available.
            requireAuthority(lane && command.runId === scope.scopeId
              && command.scopeDigest === scope.scopeDigest && Object.keys(command).length === 5, 'authority_denied');
            const run = await loadRun(tx, key, scope, command.runId);
            requireAuthority(run.workflow === 'text_goal', 'authority_denied');
            await requireCurrentRun(tx, key, run);
            liveScope(scope, readTime(clock));
            if (run.complete === true) return { complete: true };
            requireAuthority(await settledTypedQuestion(tx, key, scope, run), 'step_not_ready');
            tx.set(key('runs', run.runId), { ...run, complete: true });
            return { complete: true };
          }
          case 'claim_measurement': {
            await requireQuestionGrant(tx, key, actor, scope, catalog, clock);
            const decision = await claimMeasurement(tx, key, scope, workspace, command, catalog, clock);
            if (lane) await recordDeviceClaim(tx, key, lane, command, 'measure_input', decision, clock);
            return decision;
          }
          case 'reserve': {
            await requireQuestionGrant(tx, key, actor, scope, catalog, clock);
            const permit = await reserve(tx, key, scope, workspace, command, receiptId, catalog, clock);
            // issuedAtMs keeps a replayed permit's record unchanged.
            if (lane) recordQuestionEvent(tx, key, permit.binding.runId, 'permit', permit.issuedAtMs, permit.reservationId);
            return permit;
          }
          case 'claim_dispatch': {
            await requireQuestionGrant(tx, key, actor, scope, catalog, clock);
            const decision = await claimDispatch(tx, key, scope, workspace, command, catalog, clock);
            if (lane) await recordDeviceClaim(tx, key, lane, command, 'invoke_sdk', decision, clock);
            return decision;
          }
          case 'release':
            return release(tx, key, scope, command);
          case 'revoke': {
            const saveMutation = await rememberMutation(tx, key, scope, command, [scope.scopeId]);
            saveMutation();
            if (scope.revoked) return { revoked: true, epoch: scope.epoch };
            const epoch = scope.epoch + 1;
            const sequence = workspace.sequence + 1;
            requireAuthority(counter(epoch) && counter(sequence));
            tx.set(key(), { sequence });
            tx.set(key('scopes', scope.scopeId), { ...scope, revoked: true, cloudAi: false, epoch });
            if (lane) recordQuestionEvent(tx, key, scope.scopeId, 'revoke', readTime(clock));
            return { revoked: true, epoch };
          }
          default:
            throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' });
        }
      });
    },
    async revokeRelayPair(actor) {
      requireAuthority(actor.role === 'requester', 'authority_denied');
      const key = workspaceKey(actor, actor.workspaceId);
      return store.runTransaction(async (tx) => {
        const pair = await relayPair(tx, key, actor);
        tx.set(key('relayPairs', actor.requesterSessionId), { ...pair, revoked: true });
        return { revoked: true };
      });
    },
    async activeRelaySigners(keyIds) {
      requireAuthority(keyIds.every((id) => validId(id)));
      return store.runTransaction(async (tx) => {
        const flags = await Promise.all(keyIds.map((id) => tx.get(signerPath(id))));
        return keyIds.filter((_, index) => flags[index]?.active === true);
      });
    },
    async allowRelaySigner(keyId) {
      requireAuthority(validId(keyId));
      const path = signerPath(keyId);
      return store.runTransaction(async (tx) => {
        const prior = await tx.get(path);
        requireAuthority(prior?.active !== false, 'authority_denied');
        if (!prior) tx.set(path, { active: true });
      });
    },
    async revokeRelaySigner(keyId) {
      requireAuthority(validId(keyId));
      const path = signerPath(keyId);
      return store.runTransaction(async (tx) => {
        await tx.get(path);
        tx.set(path, { active: false });
      });
    },
    async issueRelayCapability(authenticated, input, request) {
      const actor = structuredClone(authenticated);
      const command = structuredClone(input);
      const key = workspaceKey(actor, command.workspaceId);
      return store.runTransaction((tx) => issueRelay(tx, key, actor, command, request, catalog, clock));
    },
    async consumeRelayCapability(companion, input) {
      const actor = structuredClone(companion);
      const capability = structuredClone(input);
      const key = workspaceKey({ ...actor, requesterId: capability.requesterId }, capability.workspaceId);
      return store.runTransaction((tx) => consumeRelay(tx, key, actor, capability, clock, catalog));
    },
    readMailboxAuthority(tx, key, actor, capability) {
      return readRelayAuthority(tx, key, actor, capability, catalog);
    },
    async approveAndroidQuestionScope(actor, command, approveScope) {
      requireAuthority(actor.role === 'android_requester', 'authority_denied');
      return this.approveDeviceQuestionScope(actor, command, approveScope);
    },
    async verifyAndroidQuestionOutcome(actor, command, readObservation) {
      requireAuthority(actor.role === 'android_requester', 'authority_denied');
      return this.verifyDeviceQuestionOutcome(actor, command, readObservation);
    },
    async approveDeviceQuestionScope(actor, command, approveScope) {
      const lane = deviceQuestionLanes[actor?.role];
      requireAuthority(lane, 'authority_denied');
      requireAuthority(actor.explicitRequest === true, 'explicit_request_required');
      const key = workspaceKey(actor, command.workspaceId);
      const binding = deviceQuestionBinding(lane, actor, command, catalog);
      const fingerprint = hash(binding);
      const grantPath = key(lane.grants, binding.runId);
      async function check(tx) {
        await requireDeviceSession(tx, key, actor, lane, clock);
        const prior = await tx.get(grantPath);
        const existing = await tx.get(key('scopes', binding.runId));
        const now = readTime(clock);
        requireAuthority(binding.deadlineMs > now && binding.deadlineMs - now <= (binding.workflow === 'capture' ? CAPTURE_MS : lane.maxMs), 'expired');
        requireAuthority(prior ? prior.fingerprint === fingerprint : !existing, 'authority_denied');
        return prior;
      }
      await store.runTransaction(check);
      requireAuthority(await approveScope(structuredClone(binding)) === true, 'authority_denied');
      return store.runTransaction(async (tx) => {
        const prior = await check(tx);
        if (!prior && binding.workflow === 'capture') {
          // All decisions still precede publication in the same transaction. No
          // client command can substitute members after this approved binding.
          await registerCaptureGrant(tx, key, {scopeId:binding.runId,requesterId:binding.requesterId,
            cloudAi:true,revoked:false,registeredAtMs:readTime(clock),expiresAtMs:binding.deadlineMs,policyIds:binding.policyIds},
          {contextSetId:binding.runId,grantId:binding.runId,policyId:binding.capturePolicyId,
            attempts:binding.attempts,members:binding.captureMembers}, clock, catalog);
        }
        if (!prior) tx.set(grantPath, { ...binding, fingerprint, deleteAfterMs: binding.deadlineMs + DAY_MS });
        return questionResult(command);
      });
    },
    async verifyDeviceQuestionOutcome(actor, command, readObservation) {
      const lane = deviceQuestionLanes[actor?.role];
      requireAuthority(lane, 'authority_denied');
      const key = workspaceKey(actor, command.workspaceId);
      const inspect = (tx) => inspectDeviceQuestionOutcome(tx, key, lane, actor, command, catalog, clock);
      const first = await store.runTransaction(inspect);
      if (first.effect.confirmed) return questionResult(command);
      const observation = structuredClone(await readObservation(structuredClone(first.binding)));
      requireAuthority(observation && validId(observation.evidenceId) && counter(observation.observedAtMs)
        && observation.kind === first.binding.kind && observation.bindingSha256 === first.binding.bindingSha256,
      'question_observation_unverified');

      return store.runTransaction(async (tx) => {
        const { binding, effect, effectPath, scope, now } = await inspect(tx);
        requireAuthority(observation.bindingSha256 === binding.bindingSha256 && observation.observedAtMs >= binding.admittedAtMs
          && observation.observedAtMs <= now && observation.observedAtMs < binding.deadlineMs, 'question_observation_unverified');
        if (effect.confirmed) return questionResult(command);
        const evidencePath = lane.evidence + '/' + hash(observation.evidenceId);
        requireAuthority(!await tx.get(evidencePath), 'question_observation_unverified');
        const freshClock = () => {
          const current = readTime(clock);
          requireAuthority(current < binding.deadlineMs, 'expired');
          return current;
        };
        if (effect.kind === 'measure_input') {
          if (observation.localUnavailable === true) {
            const measurementKey = key('measurements', [command.runId, effect.measurement.stepIndex]);
            const measurement = await tx.get(measurementKey);
            const step = await tx.get(key('steps', [command.runId, effect.measurement.stepIndex]));
            requireAuthority(actor.role === 'android_requester' && binding.androidHybridPlan === true
              && binding.androidHybridMode === 'prefer_on_device' && !step
              && measurement?.confirmedAtMs === undefined && measurement?.localUnavailableAtMs === undefined
              && measurement?.effectSha256 === effect.effectSha256
              && canonical(measurement.binding) === canonical(effect.measurement), 'question_observation_unverified');
            tx.set(measurementKey, { ...measurement, localUnavailableAtMs: observation.observedAtMs });
          } else {
            await confirmMeasurement(tx, key, scope, { workspaceId: command.workspaceId, binding: effect.measurement,
              effectSha256: effect.effectSha256, observedAtMs: observation.observedAtMs }, freshClock);
          }
        } else {
          const source = observation.inferenceSource;
          const sourceAware = source !== undefined;
          const grant = actor.role === 'android_requester' ? await tx.get(key(lane.grants, command.runId)) : null;
          const reservation = grant?.androidHybrid === true
            ? await tx.get(key('reservations', [command.runId, effect.reservationId])) : null;
          const hybrid = reservation && catalog.get(reservation.policyId)?.androidHybrid === true;
          const hybridExplain = reservation && catalog.get(reservation.policyId)?.androidQuestion === true
            && reservation.task === 'explain' && reservation.attempts === 1 && reservation.cloudAttempts === 1;
          requireAuthority((!sourceAware && !grant?.androidHybrid) || (sourceAware
            && (actor.role === 'web_requester' || hybrid || (hybridExplain && source === 'in_cloud'))
            && ['on_device', 'in_cloud'].includes(source)),
            'question_observation_unverified');
          requireAuthority(!hybrid || (reservation.cloudAttempts === 1
            && (reservation.attempts === 2 || (reservation.attempts === 1 && source === 'in_cloud'))),
            'question_observation_unverified');
          const observedLocal = source === 'on_device' ? 1 : 0, observedCloud = 1 - observedLocal;
          requireAuthority(observation.observedCloud === observedCloud
            && (!sourceAware || observation.observedLocal === observedLocal), 'question_observation_unverified');
          // Read before reconcile's writes so Firestore's transaction ordering remains valid.
          const claimPath = sourceAware ? key('questionEvents', [command.runId, 'claim', effect.effectId]) : null;
          const claim = claimPath ? await tx.get(claimPath) : null;
          requireAuthority(!sourceAware || (claim?.kind === 'claim' && claim.runId === command.runId), 'question_observation_unverified');
          await reconcile(tx, key, scope, { workspaceId: command.workspaceId, scopeId: command.scopeId, runId: command.runId,
            reservationId: effect.reservationId, receiptId: effect.receiptId, effectId: effect.effectId,
            effectSha256: effect.effectSha256, observedLocal, observedCloud,
            verifiedUnused: hybrid && source === 'on_device' ? 1 : 0,
            verifiedUnusedCloud: hybrid && source === 'on_device' ? 1 : 0 }, hybrid ? source : null);
          if (claimPath) tx.set(claimPath, { ...claim, inferenceSource: source, provenanceEvidence: 'device_signed_receipt',
            receiptSha256: binding.receiptSha256, sourceRecordedAtMs: now });
        }
        tx.set(evidencePath, { bindingSha256: binding.bindingSha256, observedAtMs: observation.observedAtMs,
          deleteAfterMs: freshClock() + DAY_MS });
        tx.set(effectPath, { ...effect, confirmed: binding.bindingSha256,
          ...(observation.localUnavailable === true ? { localUnavailable: true } : {}) });
        return questionResult(command);
      });
    },
    async checkWindowsQuestionScope(actor, command) {
      const key = workspaceKey(actor, command.workspaceId);
      return store.runTransaction(async (tx) => {
        const { sourceState, fingerprint, policyIds, policyDigests } = await checkQuestionScope(tx, key, actor, command, clock, catalog);
        return { sourceState, fingerprint, policyIds, policyDigests };
      });
    },
    async approveWindowsQuestionScope(actor, command, preflight, selection) {
      const key = workspaceKey(actor, command.workspaceId);
      return store.runTransaction(async (tx) => {
        const { grantPath, prior, fingerprint, versions, policyIds, policyDigests, headPath, head, now, sourceState } =
          await checkQuestionScope(tx, key, actor, command, clock, catalog);
        requireAuthority(preflight.fingerprint === fingerprint && preflight.sourceState === sourceState, 'stale_authority');
        const deleteAfterMs = now + DAY_MS;
        if (headPath) {
          const [version] = versions;
          requireAuthority(selection && canonical(selection.version) === canonical(version), 'stale_authority');
          if (!head || canonical(head.version) !== canonical(version) || (!prior && head.deleteAfterMs !== deleteAfterMs)) tx.set(headPath, {
            requesterId: actor.requesterId, requesterSessionId: actor.requesterSessionId, generation: actor.generation,
            version, deleted: false, deleteAfterMs,
          });
        }
        if (!prior) tx.set(grantPath, { fingerprint, requesterId: actor.requesterId, requesterSessionId: actor.requesterSessionId,
          generation: actor.generation, scopeDigest: command.scopeDigest, sourceVersions: versions, policyIds, policyDigests, deadlineMs: command.deadlineMs,
          admitted: false, deleteAfterMs });
        return questionResult(command);
      });
    },
    async inspectWindowsQuestionOutcome(actor, command) {
      const key = workspaceKey(actor, command.workspaceId);
      return store.runTransaction(async (tx) => {
        const { binding, effect } = await inspectQuestionOutcome(tx, key, actor, command, clock, catalog);
        return effect.confirmed ? { result: questionResult(command) } : { binding };
      });
    },
    async settleWindowsQuestionOutcome(actor, command, observation) {
      const key = workspaceKey(actor, command.workspaceId);
      return store.runTransaction(async (tx) => {
        const { binding, effect, effectPath, scope, now } = await inspectQuestionOutcome(tx, key, actor, command, clock, catalog);
        if (effect.confirmed) return questionResult(command);
        requireAuthority(observation.bindingSha256 === binding.bindingSha256 && observation.kind === binding.kind
          && observation.observedAtMs >= binding.admittedAtMs && observation.observedAtMs <= binding.acceptedAtMs
          && observation.observedAtMs <= now && observation.observedAtMs < binding.deadlineMs, 'question_observation_unverified');
        const evidencePath = 'windowsQuestionEvidence/' + hash(observation.evidenceId);
        requireAuthority(!await tx.get(evidencePath), 'question_observation_unverified');
        const evidence = { ...command.claim, workspaceId: command.workspaceId };
        // These are the same M1-03 transitions used by the internal authority
        // ports. The independent evidence identity and outcome commit together.
        // Use the transaction's final time after each external/Firestore read.
        const freshClock = () => {
          const current = readTime(clock);
          requireAuthority(current < binding.deadlineMs, 'expired');
          return current;
        };
        if (binding.kind === 'measure_input') {
          await confirmMeasurement(tx, key, scope, { ...evidence, observedAtMs: observation.observedAtMs }, freshClock);
        } else {
          requireAuthority(observation.observedCloud === 1, 'question_observation_unverified');
          await reconcile(tx, key, scope, { ...evidence, observedLocal: 0, observedCloud: observation.observedCloud, verifiedUnused: 0 });
        }
        const settledAt = freshClock();
        tx.set(evidencePath, { bindingSha256: binding.bindingSha256, observedAtMs: observation.observedAtMs, deleteAfterMs: settledAt + DAY_MS });
        tx.set(effectPath, { ...effect, confirmed: binding.bindingSha256 });
        return questionResult(command);
      });
    },
    // The caller authorizes changes to the workspace's source metadata before using this port.
    async recordSource(authenticated, input) {
      const actor = structuredClone(authenticated);
      const evidence = structuredClone(input);
      const key = workspaceKey(actor, evidence?.workspaceId);
      return store.runTransaction((tx) => recordSource(tx, key, evidence));
    },
    // The caller first verifies evidence from the registered capture host.
    async registerCaptureGrant(authenticated, input) {
      const actor = structuredClone(authenticated);
      const evidence = structuredClone(input);
      const key = workspaceKey(actor, evidence?.workspaceId);
      return store.runTransaction(async (tx) => {
        const scope = await loadScope(tx, key, actor, evidence.scopeId);
        return registerCaptureGrant(tx, key, scope, evidence, clock, catalog);
      });
    },
    async confirmMeasurement(authenticated, input) {
      const actor = structuredClone(authenticated);
      const evidence = structuredClone(input);
      const key = workspaceKey(actor, evidence?.workspaceId);
      return store.runTransaction(async (tx) => {
        const scope = await loadScope(tx, key, actor, evidence.binding?.scopeId);
        return confirmMeasurement(tx, key, scope, evidence, clock);
      });
    },
    // Only the service's verified outcome path can call this method.
    // Client commands cannot assert provider observations or refund a claimed permit.
    async reconcile(authenticated, input) {
      const actor = structuredClone(authenticated);
      const evidence = structuredClone(input);
      const key = workspaceKey(actor, evidence?.workspaceId);
      return store.runTransaction(async (tx) => {
        const scope = await loadScope(tx, key, actor, evidence.scopeId);
        return reconcile(tx, key, scope, evidence);
      });
    },
  };
}
