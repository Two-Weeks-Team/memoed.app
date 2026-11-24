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
