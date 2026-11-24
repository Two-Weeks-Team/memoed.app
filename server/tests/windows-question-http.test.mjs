import assert from 'node:assert/strict';
import test from 'node:test';
import { createAuthorityHttpServer } from '../src/main.mjs';

test('the real entrypoint recognizes the question verifier route and fails closed without a trusted port', async () => {
  let authorized = 0;
  const service = createAuthorityHttpServer({
    authority: { execute() { throw new Error('Unexpected authority execution'); } },
    authenticate() {
      authorized++;
      return { role: 'requester', workspaceId: 'workspace', ownerId: 'owner', requesterId: 'device', requesterSessionId: 'session' };
    },
  });
  try {
    const origin = await service.listen();
    const data = { operation: 'question_scope_ready', workspaceId: 'workspace', runId: 'run',
      scopeDigest: 'a'.repeat(64), sourceVersions: [], deadlineMs: 2000, policyIds: ['plan', 'explain'] };
    async function post(path) {
      return fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    }
    const result = await post('/v0/windows-question-verification');
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { error: 'question_verifier_unavailable' });
    assert.equal(authorized, 1);
    assert.equal((await post('/v0/authority')).status, 400);
  } finally { await service.close(); }
});

test('the Android verification endpoint binds its signed actor and grants no scope without a trusted observer', async () => {
  const command = { operation: 'question_scope_ready', workspaceId: 'workspace', scopeId: 'run', runId: 'run',
    scopeDigest: 'a'.repeat(64), deadlineMs: 45_000, pttAudioSha256: 'b'.repeat(64),
    policyIds: ['android-ptt_asr', 'android-plan', 'android-explain'] };
  let role = 'android_requester';
  const service = createAuthorityHttpServer({
    authority: { execute() { throw new Error('Unexpected authority execution'); } },
    authenticate() { return { role, workspaceId: 'workspace', ownerId: 'owner', requesterId: 'device' }; },
    androidQuestionVerification: { approveScope() { throw new Error('Unexpected approval without observer'); } },
  });
  try {
    const origin = await service.listen();
    const post = (data) => fetch(origin + '/v0/android-question-verification', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    assert.equal((await post(command)).status, 503);
    assert.equal((await post({ ...command, audio: 'unexpected' })).status, 400);
    role = 'requester';
    assert.equal((await post(command)).status, 403);
  } finally { await service.close(); }
});
