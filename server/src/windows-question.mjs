export const windowsQuestionPath = '/v0/windows-question-verification';
export const windowsQuestionOperations = new Set([
  'question_scope_ready', 'question_verify_measurement', 'question_verify_invocation',
]);

const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every((field) => Object.hasOwn(value, field));
const id = (value, limit = 128) => typeof value === 'string' && value.length > 0 && value.length <= limit
  && !/[^A-Za-z0-9._:-]/u.test(value);
const digest = (value) => typeof value === 'string' && value.length === 64 && !/[^a-f0-9]/u.test(value);
const count = (value) => Number.isSafeInteger(value) && value >= 0;
const common = ['operation', 'workspaceId', 'runId', 'scopeDigest'];
const sources = ['sourceId', 'contentRevision', 'rowRevision', 'contentDigest', 'tombstoneGeneration', 'accessEpoch'];
const bindFields = ['workspaceId', 'scopeId', 'requestKey', 'requesterId', 'runId', 'effectId', 'stepIndex', 'leaseGeneration',
  'epoch', 'sourceRevision', 'serverSequence', 'deadlineMs', 'scopeDigest', 'policyDigest', 'payloadSha256'];

function version(value) {
  return exact(value, sources) && id(value.sourceId) && digest(value.contentDigest)
    && ['contentRevision', 'rowRevision', 'tombstoneGeneration', 'accessEpoch'].every((field) => count(value[field]))
    && value.tombstoneGeneration === 0 && value.accessEpoch > 0 && value.contentRevision > 0 && value.rowRevision > 0;
}
const windowsSources = (items) => Array.isArray(items) && items.length <= 1 && items.every(version);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function matchesSelection(actor, command, selection) {
  if (command.sourceVersions.length === 0) return selection === null;
  return exact(selection, ['ownerId', 'workspaceId', 'requesterId', 'requesterSessionId', 'generation', 'kind', 'status', 'version'])
    && selection.ownerId === actor.ownerId && selection.workspaceId === command.workspaceId
    && selection.requesterId === actor.requesterId && selection.requesterSessionId === actor.requesterSessionId
    && selection.generation === actor.generation && ['note', 'web'].includes(selection.kind)
    && selection.status === 'active' && version(selection.version);
}

function validateOutcome(actor, command, measuring) {
  const claim = command.claim;
  if (!exact(command, [...common, 'effectId', 'effectSha256', 'receiptSha256', 'claim'])
    || !id(command.effectId, 149) || !digest(command.receiptSha256)
    || !digest(command.effectSha256) || claim?.effectSha256 !== command.effectSha256
    || claim?.idempotencyKey !== command.effectId) return false;
  if (measuring) {
    const binding = claim.binding;
    return exact(claim, ['operation', 'idempotencyKey', 'effectSha256', 'policyId', 'binding', 'sourceVersions'])
      && claim.operation === 'claim_measurement' && id(claim.policyId) && windowsSources(claim.sourceVersions)
      && exact(binding, bindFields) && binding.workspaceId === command.workspaceId && binding.requesterId === actor.requesterId
      && binding.runId === command.runId && binding.scopeId === command.runId && binding.requestKey === command.runId
      && binding.scopeDigest === command.scopeDigest && binding.effectId === command.effectId
      && ['stepIndex', 'leaseGeneration', 'epoch', 'sourceRevision', 'serverSequence', 'deadlineMs'].every((field) => count(binding[field]))
      && digest(binding.payloadSha256) && digest(binding.policyDigest);
  }
  return exact(claim, ['operation', 'idempotencyKey', 'effectId', 'effectSha256', 'scopeId', 'runId',
    'reservationId', 'receiptId', 'payloadSha256', 'policyDigest']) && claim.operation === 'claim_dispatch'
    && claim.runId === command.runId && claim.scopeId === command.runId && claim.effectId === command.effectId
    && id(claim.reservationId, 149) && id(claim.receiptId) && digest(claim.payloadSha256) && digest(claim.policyDigest);
}

export function createWindowsQuestionVerification({ authority, verification }) {
  return async (actor, command) => {
    if (actor?.role !== 'requester' || actor.workspaceId !== command.workspaceId
      || !id(actor.ownerId) || !id(actor.requesterId) || !id(actor.requesterSessionId)) throw failure('authority_denied');
    if (!id(command.workspaceId) || !id(command.runId) || !digest(command.scopeDigest)) throw failure('invalid_request');
    const opening = command.operation === 'question_scope_ready';
    if (opening) {
      if (!exact(command, [...common, 'deadlineMs', 'sourceVersions', 'policyIds']) || !count(command.deadlineMs)
        || !windowsSources(command.sourceVersions) || !Array.isArray(command.policyIds) || command.policyIds.length !== 2
        || !command.policyIds.every((value) => id(value)) || command.policyIds[0] === command.policyIds[1])
        throw failure('invalid_request');
    } else if (!validateOutcome(actor, command, command.operation === 'question_verify_measurement')) throw failure('invalid_request');
    if (typeof verification?.approveScope !== 'function' || typeof verification?.readObservation !== 'function')
      throw failure('question_verifier_unavailable');

    if (opening) {
      // This is a server-owned workspace policy hook. The requester supplies
      // only its selected version references and intent, never source authority.
      const preflight = await authority.checkWindowsQuestionScope(actor, command);
      const approval = await verification.approveScope(structuredClone({
        ownerId: actor.ownerId, requesterId: actor.requesterId, requesterSessionId: actor.requesterSessionId,
        generation: actor.generation, workspaceId: command.workspaceId, runId: command.runId, scopeDigest: command.scopeDigest,
        sourceVersions: command.sourceVersions, deadlineMs: command.deadlineMs, policyIds: preflight.policyIds, policyDigests: preflight.policyDigests,
      }));
      if (!exact(approval, ['approved', 'selection']) || approval.approved !== true) throw failure('authority_denied');
      const selection = structuredClone(approval.selection);
      if (!matchesSelection(actor, command, selection)) throw failure('authority_denied');
      return authority.approveWindowsQuestionScope(actor, command, preflight, selection);
    }
    const inspection = await authority.inspectWindowsQuestionOutcome(actor, command);
    if (inspection.result) return inspection.result;
    // A server-owned observer resolves a bound dispatch from independent
    // evidence. The client's receipt digest is a correlation hint only.
    const observation = await verification.readObservation(structuredClone(inspection.binding));
    const observationFields = ['evidenceId', 'bindingSha256', 'observedAtMs', 'kind'];
    if (command.operation === 'question_verify_invocation') observationFields.push('observedCloud');
    if (!exact(observation, observationFields) || !id(observation.evidenceId) || !digest(observation.bindingSha256)
      || !count(observation.observedAtMs) || observation.kind !== inspection.binding.kind
      || (command.operation === 'question_verify_invocation' && observation.observedCloud !== 1))
      throw failure('question_observation_unverified');
    return authority.settleWindowsQuestionOutcome(actor, command, structuredClone(observation));
  };
}
