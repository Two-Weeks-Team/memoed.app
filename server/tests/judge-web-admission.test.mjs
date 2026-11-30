import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAuthorityHttpServer } from '../src/main.mjs';

test('judge web enrollment and existing device runs require the trusted proxy', async t => {
  const key = 'synthetic-local-proxy-key-1a5e8f3d27165';
  const actor = { ownerId: 'new-judge', role: 'web_requester' };
  const accounts = { 'new-judge': actor, operator: { ownerId: 'operator' }, ios: { ownerId: 'ios', role: 'ios_requester' } };
  let executed = 0;
  const execute = () => { ++executed; return { accepted: true }; };
  const check = credentials => {
    if (credentials.appCheckToken !== 'fixture-app-check') throw Object.assign(new Error(), { code: 'authority_denied' });
    return accounts[credentials.authorization?.slice(7)];
  };
  const http = createAuthorityHttpServer({
    authority: { execute }, authenticate: check, authenticateOwner: check, authenticateAccount: check,
    relayRoutes: new Map([['begin_web_enrollment', { account: true, execute }], ['issue_device_challenge', { ownerOnly: true, execute }]]),
    judgeWebAdmission: { key, operators: ['operator'] },
  });
  t.after(() => http.close());
  const origin = await http.listen(0, '127.0.0.1');
  const post = (operation, uid = 'new-judge', proxy, appCheck = 'fixture-app-check', extra = {}) =>
    fetch(origin + '/v0/authority', {
      method: 'POST', body: JSON.stringify({ operation, ...extra }), headers: {
        'Content-Type': 'application/json', Authorization: 'Bearer ' + uid, 'X-Firebase-AppCheck': appCheck,
        ...(proxy ? { 'X-Memoed-Judge-Proxy': proxy } : {}),
      },
    });
  assert.equal((await post('begin_web_enrollment')).status, 403);
  assert.equal((await post('reserve')).status, 403);
  assert.equal((await post('issue_device_challenge', 'new-judge', 'bad', undefined, { role: 'web_requester' })).status, 403);
  assert.equal(executed, 0);
  assert.equal((await post('begin_web_enrollment', 'new-judge', key, '')).status, 403);
  assert.equal((await post('begin_web_enrollment', 'new-judge', key)).status, 200);
  assert.equal((await post('reserve', 'new-judge', key)).status, 200);
  assert.equal((await post('begin_web_enrollment', 'operator')).status, 200);
  assert.equal((await post('reserve', 'ios')).status, 200);
  assert.equal(executed, 4);
});
