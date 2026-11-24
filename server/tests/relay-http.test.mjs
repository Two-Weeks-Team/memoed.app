import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { deleteApp, initializeApp } from 'firebase/app';
import { connectAuthEmulator, createUserWithEmailAndPassword, getAuth } from 'firebase/auth';

import { verifyServerCapability } from '../authority/capability-wire.mjs';
import { proofBytes } from '../src/device-proof.mjs';
import { createDemoAuthorityService } from '../src/main.mjs';
import { registrationProofBytes } from '../src/provisioning.mjs';

const projectId = process.env.GCLOUD_PROJECT;
const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST;
assert.match(projectId ?? '', /^demo-[a-z0-9-]+$/u);
assert.match(authHost ?? '', /^127\.0\.0\.1:\d+$/u);
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^127\.0\.0\.1:\d+$/u);

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const encode = (data) => Buffer.from(data).toString('base64url');
const p256 = { name: 'ECDSA', namedCurve: 'P-256' };
const ecdsa = { name: 'ECDSA', hash: 'SHA-256' };

test('Android enrollment and signed requests use the registered Firebase app without relay credentials', async () => {
  const workspaceId = randomUUID();
  const app = initializeApp({ projectId, apiKey: 'demo-only' }, workspaceId);
  let service;
  try {
    const auth = getAuth(app);
    connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
    const { user } = await createUserWithEmailAndPassword(auth, workspaceId + '@example.test', 'SyntheticOnly-12345');
    const identity = await crypto.subtle.generateKey(p256, true, ['sign', 'verify']);
    const selection = { workspaceId, sessionId: 'demo-android', firebaseAppId: '1:42:android:abcdef',
      publicKey: encode(await crypto.subtle.exportKey('spki', identity.publicKey)), enrollmentProof: 'synthetic-approved-device' };
    const policies = ['ptt_asr', 'plan', 'explain'].map((task) => ({ id: 'android-' + task, task,
      digest: sha256(task), workflow: 'ptt_goal', attempts: 1, cloudAttempts: 1, countTokens: true, androidQuestion: true }));
    const textPolicies = ['plan', 'explain'].map((task) => ({ id: 'android-text-' + task, task,
      digest: sha256('text-' + task), workflow: 'text_goal', attempts: 1, cloudAttempts: 1, countTokens: true, androidQuestion: true }));
    const approvedScopes = [];
    const appChecks = [];
    service = await createDemoAuthorityService({
      projectId, policies: [...policies, ...textPolicies], verifyAppCheck: (token) => ['fixture-web', 'fixture-android'].includes(token),
      verifyAndroidAppCheck(token, binding) {
        appChecks.push({ token, binding });
        return token === 'fixture-android' && binding.ownerId === user.uid && binding.firebaseAppId === selection.firebaseAppId;
      },
      androidEnrollment: { verifyEnrollment: ({ ownerId, ...candidate }) => ownerId === user.uid
        && JSON.stringify(candidate) === JSON.stringify(selection)
        ? { evidenceId: 'fixture-confirmation', expiresAtMs: Date.now() + 20_000 } : null },
      androidQuestionVerification: {
        approveScope: (binding) => approvedScopes.push(binding) > 0 && binding.ownerId === user.uid
          && binding.requesterSessionId === selection.sessionId,
        readObservation: () => null,
      },
    });
    const origin = await service.listen();
    const idToken = await user.getIdToken();
    async function send(command, { proof, appCheck = 'fixture-android', authorized = true, path = '/v0/authority' } = {}) {
      const response = await fetch(origin + path, { method: 'POST', headers: {
        'content-type': 'application/json', 'x-firebase-appcheck': appCheck,
        ...(authorized ? { authorization: 'Bearer ' + idToken } : {}),
        ...(proof ? { 'x-memoed-requester-proof': proof } : {}),
      }, body: JSON.stringify(command) });
      return { status: response.status, ...await response.json() };
    }
    const enroll = { operation: 'register_android_device', selection };
    const role = 'android_requester';
    const challenge = { operation: 'issue_device_challenge', workspaceId, role, sessionId: selection.sessionId };
    assert.deepEqual(await send(enroll, { authorized: false }), { status: 401, error: 'authentication_required' });
    assert.deepEqual(await send(challenge), { status: 403, error: 'invalid_proof_scope' });
    const enrolled = await send(enroll);
    assert.equal(enrolled.status, 200);
    assert.equal(enrolled.result.firebaseAppId, selection.firebaseAppId);
    assert.deepEqual(await send(enroll), { status: 403, error: 'provisioning_denied' });
    assert.deepEqual(await send({ ...challenge, role: 'requester' }), { status: 403, error: 'invalid_proof_scope' });

    const command = { operation: 'snapshot', workspaceId, scopeId: 'unregistered-scope' };
    async function newProof(input = command, explicitRequest = false) {
      const opened = await send(challenge);
      assert.equal(opened.status, 200);
      const fields = { ...opened.result, role, ownerId: user.uid, workspaceId, sessionId: selection.sessionId,
        bodySha256: sha256(JSON.stringify(input)), explicitRequest };
      const signature = encode(await crypto.subtle.sign(ecdsa, identity.privateKey, proofBytes(fields)));
      return encode(JSON.stringify({ ...fields, signature }));
    }
    assert.deepEqual(await send(command, { proof: await newProof(), appCheck: 'fixture-web' }),
      { status: 403, error: 'authority_denied' });
    const proof = await newProof();
    const rejected = await send(command, { proof });
    assert.equal(rejected.status, 403); // The registered device still has no authority over this scope.
    assert.deepEqual(await send(command, { proof }), { status: 403, error: 'authority_denied' });
    assert.deepEqual(appChecks, ['fixture-web', 'fixture-android'].map((token) => ({ token,
      binding: { ownerId: user.uid, firebaseAppId: selection.firebaseAppId } })));

    const runId = 'android-fixture-run';
    const pttAudio = { acquisitionEndMs: 3_000, acquisitionStartMs: 1_000,
      audioSegments: [{ endMs: 3_000, id: 'voice', mimeType: 'audio/wav', serializedBytes: 8_000,
        sha256: 'a'.repeat(64), startMs: 1_000 }], clockDomain: 'demo', contextRef: 'audio-context', frames: [] };
    const opening = { operation: 'question_scope_ready', workspaceId, scopeId: runId, runId,
      scopeDigest: sha256('synthetic-voice-scope'), pttAudioSha256: sha256(JSON.stringify(pttAudio)),
      deadlineMs: Date.now() + 45_000, policyIds: policies.map(({ id }) => id) };
    const ask = (approval) => newProof(opening, approval).then((proof) =>
      send(opening, { proof, path: '/v0/android-question-verification' }));
    assert.deepEqual(await ask(false), { status: 403, error: 'explicit_request_required' });
    assert.deepEqual(await ask(true), { status: 200, result: { verified: true, runId, scopeDigest: opening.scopeDigest } });
    const registration = { operation: 'register_scope', workspaceId, scopeId: runId, scopeDigest: opening.scopeDigest,
      sourceRevision: 1, sourceVersions: [], cloudAi: true, sync: false, share: false, policyIds: opening.policyIds, pttAudio };
    assert.equal((await send(registration, { proof: await newProof(registration, true) })).result?.scopeDigest, opening.scopeDigest);
    const lease = { operation: 'acquire_lease', workspaceId, scopeId: runId, runId, goalId: runId, requestKey: runId,
      workflow: 'ptt_goal', deadlineMs: opening.deadlineMs };
    assert.equal((await send(lease, { proof: await newProof(lease, true) })).result?.deadlineMs, opening.deadlineMs);

    // A typed question has no original recording: its grant binds the text input digest and text_goal policies.
    const textRunId = 'android-text-fixture-run';
    const textInputSha256 = sha256('Where did I save the synthetic beach note?');
    const original = { sourceId: 'local-beach-note', contentRevision: 1, rowRevision: 1,
      contentDigest: sha256('synthetic beach note'), tombstoneGeneration: 0, accessEpoch: 1 };
    const textOpening = { operation: 'question_scope_ready', workspaceId, scopeId: textRunId, runId: textRunId,
      scopeDigest: sha256('synthetic-text-scope'), textInputSha256, sourceVersions: [original], deadlineMs: Date.now() + 45_000,
      policyIds: textPolicies.map(({ id }) => id) };
    const askText = (command) => newProof(command, true).then((proof) =>
      send(command, { proof, path: '/v0/android-question-verification' }));
    assert.deepEqual(await askText({ ...textOpening, policyIds: [textPolicies[0].id, policies[2].id] }),
      { status: 403, error: 'policy_denied' });
    assert.deepEqual(await askText({ ...textOpening, pttAudioSha256: opening.pttAudioSha256 }),
      { status: 400, error: 'invalid_request' });
    const { sourceVersions: _sources, ...sourcelessOpening } = textOpening;
    for (const sourceless of [sourcelessOpening, { ...textOpening, sourceVersions: [] }]) {
      assert.deepEqual(await askText(sourceless), { status: 400, error: 'invalid_request' });
    }
    assert.deepEqual(await askText(textOpening),
      { status: 200, result: { verified: true, runId: textRunId, scopeDigest: textOpening.scopeDigest } });
    const textBinding = approvedScopes.at(-1);
    assert.equal(textBinding.workflow, 'text_goal');
    assert.equal(textBinding.textInputSha256, textInputSha256);
    assert.equal(textBinding.pttAudioSha256, undefined);
    assert.deepEqual(textBinding.sourceVersions, [original]);
    assert.deepEqual(textBinding.policyIds, textPolicies.map(({ id }) => id).sort());
    assert.deepEqual(textBinding.policyDigests, textBinding.policyIds.map((id) => textPolicies.find((policy) => policy.id === id).digest));
    const textRegistration = { operation: 'register_scope', workspaceId, scopeId: textRunId, scopeDigest: textOpening.scopeDigest,
      sourceRevision: 1, sourceVersions: [original], cloudAi: true, sync: false, share: false, policyIds: textOpening.policyIds,
      textInputSha256 };
    const registerText = (command) => newProof(command, true).then((proof) => send(command, { proof }));
    assert.deepEqual(await registerText({ ...textRegistration, textInputSha256: sha256('another question') }),
      { status: 403, error: 'authority_denied' });
    assert.deepEqual(await registerText({ ...textRegistration, pttAudio }), { status: 403, error: 'authority_denied' });
    assert.deepEqual(await registerText({ ...textRegistration, sourceVersions: [] }), { status: 403, error: 'authority_denied' });
    assert.deepEqual(await registerText({ ...textRegistration, sourceVersions: [{ ...original, rowRevision: 2 }] }),
      { status: 403, error: 'authority_denied' });
    assert.equal((await registerText(textRegistration)).result?.scopeDigest, textOpening.scopeDigest);
    const textLease = { operation: 'acquire_lease', workspaceId, scopeId: textRunId, runId: textRunId, goalId: textRunId,
      requestKey: textRunId, workflow: 'text_goal', deadlineMs: textOpening.deadlineMs };
    assert.deepEqual(await registerText({ ...textLease, workflow: 'ptt_goal' }), { status: 403, error: 'authority_denied' });
    assert.equal((await registerText(textLease)).result?.deadlineMs, textOpening.deadlineMs);
    const textSnapshot = { operation: 'snapshot', workspaceId, scopeId: textRunId, runId: textRunId };
    const current = (await send(textSnapshot, { proof: await newProof(textSnapshot) })).result;
    assert.equal(current.cloudAi, true);
    assert.equal(current.scopeDigest, textOpening.scopeDigest);
    assert.deepEqual(current.sourceVersions, [original]);
    // A device can settle a run only once every step it opened is reconciled; this run opened none.
    const settle = { operation: 'settle_question', workspaceId, scopeId: textRunId, runId: textRunId,
      scopeDigest: textOpening.scopeDigest };
    assert.deepEqual(await send(settle, { proof: await newProof(settle) }), { status: 409, error: 'step_not_ready' });
  } finally {
    await service?.close();
    await deleteApp(app);
  }
});

test('Auth Emulator and HTTP bind provisioned requester and companion to one server dispatch', async () => {
  const workspaceId = randomUUID();
  const policyId = 'policy-fixture';
  const policyDigest = sha256('fixed policy');
  const signer = await crypto.subtle.generateKey(p256, false, ['sign', 'verify']);
  const keyId = 'relay-' + workspaceId;
  const server = await createDemoAuthorityService({
    projectId, verifyAppCheck: (token) => token === 'fixture-app-check',
    policies: [{
      id: policyId, digest: policyDigest, workflow: 'text_goal', task: 'plan', attempts: 1, cloudAttempts: 1, countTokens: true,
      relay: { surface: 'firebase_web', sdkVersion: '13.3.0', transportId: 'chrome-document-companion-v1', requestedMode: 'only_in_cloud',
      modelProfileId: 'synthetic-text-profile', modelConfigDigest: 'synthetic-minimal-v1', modelProfileSha256: sha256('fixture-model-profile') },
    }],
    relay: {
      signer: { keyId, privateKey: signer.privateKey }, keys: new Map([[keyId, signer.publicKey]]),
      verifyConfirmation: ({ fingerprint, confirmation }) => confirmation === 'fixture-confirmed:' + fingerprint,
    },
  });
  const apps = [];
  try {
    const origin = await server.listen();
    async function account() {
      const id = randomUUID();
      const app = initializeApp({ projectId, apiKey: 'demo-only' }, id);
      apps.push(app);
      const auth = getAuth(app);
      connectAuthEmulator(auth, 'http://' + authHost, { disableWarnings: true });
      const { user } = await createUserWithEmailAndPassword(auth, id + '@example.test', 'SyntheticOnly-12345');
      return { ownerId: user.uid, token: await user.getIdToken() };
    }

    async function send(body, actor, proof) {
      const response = await fetch(origin + '/v0/authority', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-firebase-appcheck': 'fixture-app-check',
          ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
          ...(proof ? { 'x-memoed-requester-proof': proof } : {}),
        },
        body,
      });
      return { status: response.status, ...await response.json() };
    }

    const [owner, other] = await Promise.all([account(), account()]);
    const [requesterKey, companionKey] = await Promise.all([
      crypto.subtle.generateKey(p256, true, ['sign', 'verify']),
      crypto.subtle.generateKey(p256, true, ['sign', 'verify']),
    ]);
    const selection = {
      workspaceId, requesterSessionId: 'requester-session-a',
      origin: 'chrome-extension://' + 'a'.repeat(32), context: 'chrome_extension',
      companionSessionId: 'companion-session-a', companionOrigin: 'https://companion.memoed.test',
      requesterPublicKey: encode(await crypto.subtle.exportKey('spki', requesterKey.publicKey)),
      companionPublicKey: encode(await crypto.subtle.exportKey('spki', companionKey.publicKey)),
    };
    const begin = JSON.stringify({ operation: 'begin_provisioning', selection });
    assert.deepEqual(await send(begin), { status: 401, error: 'authentication_required' });
    const claimedPrincipal = JSON.stringify({ operation: 'begin_provisioning', selection: { ...selection, requesterId: 'claimed-device-id' } });
    const invalid = await send(claimedPrincipal, owner);
    assert.equal(invalid.status, 403);
    assert.equal(invalid.error, 'provisioning_denied');
    const opened = await send(begin, owner);
    assert.equal(opened.status, 200);
    const intent = opened.result;
    const requesterSignature = encode(await crypto.subtle.sign(ecdsa, requesterKey.privateKey, registrationProofBytes(intent, 'requester')));
    const companionSignature = encode(await crypto.subtle.sign(ecdsa, companionKey.privateKey, registrationProofBytes(intent, 'companion')));
    const confirm = JSON.stringify({ operation: 'confirm_provisioning', proof: {
      workspaceId, intentId: intent.intentId, challenge: intent.challenge, requesterSignature, companionSignature,
      confirmation: 'fixture-confirmed:' + intent.fingerprint,
    } });
    assert.deepEqual(await send(confirm, other), { status: 403, error: 'provisioning_denied' });
    const enrolled = await send(confirm, owner);
    assert.equal(enrolled.status, 200);
    assert.equal(enrolled.result.requesterSessionId, selection.requesterSessionId);
    const { requesterId } = enrolled.result;
    assert.match(requesterId, /^device-[0-9a-f-]{36}$/u);
    const verificationKeys = await Promise.all(enrolled.result.verificationKeys.map(async ({ keyId: id, spki }) => [
      id, await crypto.subtle.importKey('spki', Buffer.from(spki, 'base64url'), p256, false, ['verify']),
    ]));

    async function signedRequest(command, role) {
      const sessionId = role === 'requester' ? selection.requesterSessionId : selection.companionSessionId;
      const privateKey = role === 'requester' ? requesterKey.privateKey : companionKey.privateKey;
      const challenge = await send(JSON.stringify({ operation: 'issue_device_challenge', workspaceId, sessionId, role }), owner);
      assert.equal(challenge.status, 200);
      const body = JSON.stringify({ workspaceId, ...command });
      const data = {
        ...challenge.result, ownerId: owner.ownerId, workspaceId, role, sessionId,
        bodySha256: sha256(body), explicitRequest: role === 'requester',
      };
      const signature = encode(await crypto.subtle.sign(ecdsa, privateKey, proofBytes(data)));
      return { body, proof: encode(JSON.stringify({ ...data, signature })) };
    }

    async function invoke(command, role = 'requester') {
      const { body, proof } = await signedRequest(command, role);
      return send(body, owner, proof);
    }
    const scopeId = 'scope-a';
    const scopeDigest = sha256('synthetic source scope');
    const scopeCommand = { operation: 'register_scope', scopeId, scopeDigest, sourceRevision: 1, sourceVersions: [],
      cloudAi: true, sync: false, share: false, policyIds: [policyId] };
    assert.deepEqual(await send(JSON.stringify({ workspaceId, ...scopeCommand }), owner), { status: 403, error: 'authority_denied' });
    assert.deepEqual(await invoke(scopeCommand, 'companion'), { status: 403, error: 'authority_denied' });
    const scope = await invoke(scopeCommand);
    assert.equal(scope.status, 200);
    assert.equal(scope.result.ownerId, owner.ownerId);

    const deadlineMs = Date.now() + 60_000;
    const runId = 'run-a';
    const requestKey = 'request-a';
    const lease = await invoke({ operation: 'acquire_lease', scopeId, runId, requestKey,
      deadlineMs, goalId: 'goal-a', workflow: 'text_goal' });
    assert.equal(lease.status, 200);
    const claim = { operation: 'claim_measurement', policyId, idempotencyKey: 'measure-a',
      sourceVersions: [], effectSha256: sha256('synthetic measure effect'), binding: {
        workspaceId, scopeId, requestKey, requesterId, runId, effectId: 'run-a:2', stepIndex: 0,
        leaseGeneration: lease.result.generation, scopeDigest, epoch: scope.result.epoch, sourceRevision: scope.result.sourceRevision,
        serverSequence: scope.result.serverSequence, payloadSha256: sha256('synthetic payload'), policyDigest, deadlineMs,
      } };
    assert.deepEqual(await invoke(claim), { status: 403, error: 'policy_denied' });
    const issued = await invoke({ operation: 'issue_capability', claim });
    assert.equal(issued.status, 200);
    const { capability } = issued.result;
    assert.equal(capability.reservationId, 'unreserved');
    assert.equal(await verifyServerCapability(capability, new Map(verificationKeys), { ...selection, requesterId, ownerId: owner.ownerId }, Date.now()), true);

    const consume = { operation: 'consume_capability', capability };
    assert.deepEqual(await invoke(consume), { status: 403, error: 'authority_denied' });
    const [first, second] = await Promise.all([invoke(consume, 'companion'), invoke(consume, 'companion')]);
    assert.deepEqual([first.result.dispatch, second.result.dispatch].sort(), [false, true]);
    const accepted = first.result.dispatch ? first.result : second.result;
    assert.equal(accepted.nonce, capability.nonce);
    assert.ok(Number.isSafeInteger(accepted.observedAtMs) && accepted.observedAtMs >= capability.issuedAtMs
      && accepted.observedAtMs < capability.expiresAtMs);
    const { body, proof } = await signedRequest(consume, 'companion');
    assert.deepEqual(await send(body, owner, proof), { status: 200, result: { dispatch: false } });
    assert.deepEqual(await send(body, owner, proof), { status: 403, error: 'authority_denied' });
    assert.deepEqual(await send(JSON.stringify({ operation: 'issue_device_challenge', workspaceId,
      sessionId: 'missing-session', role: 'requester' }), owner), { status: 403, error: 'invalid_proof_scope' });
  } finally {
    await server.close();
    await Promise.all(apps.map(deleteApp));
  }
});
