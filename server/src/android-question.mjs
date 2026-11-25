export const androidQuestionPath = '/v0/android-question-verification';
export const androidQuestionOperations = new Set([
  'question_scope_ready', 'question_verify_measurement', 'question_verify_invocation',
]);

const baseFields = ['operation', 'workspaceId', 'scopeId', 'runId', 'scopeDigest'];
const scopeFields = [...baseFields, 'deadlineMs', 'pttAudioSha256', 'policyIds'];
// A typed question binds the digest of its text input and the consented originals it may read
// instead of an original recording.
const textScopeFields = [...baseFields, 'deadlineMs', 'textInputSha256', 'sourceVersions', 'policyIds'];
const outcomeFields = [...baseFields, 'effectId', 'effectSha256', 'receiptSha256'];

function denied(code) {
  return Object.assign(new Error(code), { code });
}

export function createAndroidQuestionVerification({ authority, verification }) {
  return async (actor, command) => {
    if (actor.role !== 'android_requester' || actor.workspaceId !== command.workspaceId) throw denied('authority_denied');
    const opening = command.operation === 'question_scope_ready';
    // An outcome may carry the device-signed receipt whose SHA-256 is receiptSha256.
    const fields = !opening ? (Object.hasOwn(command, 'deviceReceipt') ? [...outcomeFields, 'deviceReceipt'] : outcomeFields)
      : Object.hasOwn(command, 'textInputSha256') ? textScopeFields : scopeFields;
    if (Object.keys(command).length !== fields.length || !fields.every((field) => Object.hasOwn(command, field))) {
      throw denied('invalid_request');
    }
    if (typeof verification?.approveScope !== 'function' || typeof verification?.readObservation !== 'function') {
      throw denied('question_verifier_unavailable');
    }
    if (opening) {
      let granted;
      const result = await authority.approveAndroidQuestionScope(actor, command, (binding) => {
        granted = binding;
        return verification.approveScope(binding);
      });
      // A verifier that issues grants describes the bound grant in the response.
      return verification.observationLimits ? { ...result, grant: { runId: granted.runId, scopeDigest: granted.scopeDigest,
        inputSha256: granted.textInputSha256 ?? granted.pttAudioSha256, deadlineMs: granted.deadlineMs,
        policyIds: granted.policyIds, policyDigests: granted.policyDigests } } : result;
    }
    const result = await authority.verifyAndroidQuestionOutcome(actor, command,
      (binding) => verification.readObservation(binding, command.deviceReceipt));
    // State in every response what the server did not observe.
    return verification.observationLimits ? { ...result, observation: { ...verification.observationLimits } } : result;
  };
}
