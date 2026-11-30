import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { judgeTestUrl } from './judge-session.mjs';

const origin = new URL(process.argv[2]).origin;
const a = { tab: randomUUID() };
const b = { tab: randomUUID() };
const request = async (verb, browser, body, requestOrigin = origin) => {
  const headers = {
    ...(browser ? { 'X-Memoed-Demo-Tab': browser.tab } : {}),
    ...(browser?.cookie ? { Cookie: browser.cookie } : {}),
    ...(body ? { 'Content-Type': 'application/json', Origin: requestOrigin } : {}),
  };
  const result = await fetch(origin + '/api/demo/' + verb, {
    headers, method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const cookie = result.headers.get('set-cookie');
  if (cookie && browser) {
    assert.match(cookie, /Path=\/api\/demo\/; Max-Age=600; HttpOnly; SameSite=Strict/);
    browser.cookie = cookie.split(';')[0];
  }
  return { status: result.status, state: await result.json() };
};

assert.equal((await request('status')).state.state,'available');
assert.equal((await request('claim', a, {}, 'https://cross-origin.invalid')).status, 403);
const claims = await Promise.all([request('claim',a,{}),request('claim',b,{})]);
assert.deepEqual(claims.map(x=>x.status).sort(), [200,409]);
const winner = claims[0].status === 200 ? a : b;
const loser = winner === a ? b : a;
const granted = claims.find(x=>x.status===200).state;
const waiting = claims.find(x=>x.status===409).state;
assert.equal(granted.hardEndsAt - granted.startedAt, 600_000);
assert.equal(granted.idleWarnAt - granted.startedAt, 60_000);
assert.equal(granted.idleEndsAt - granted.startedAt, 70_000);
assert.equal(waiting.hardEndsAt, granted.hardEndsAt);
assert.equal(waiting.generation,undefined);
assert.equal((await request('status', {...loser,cookie:winner.cookie})).state.mine,false);
assert.equal((await request('status', winner)).state.hardEndsAt, granted.hardEndsAt);
assert.equal((await request('activity',winner,{generation:granted.generation,kind:'heartbeat',ageMs:0})).status,409);
assert.equal((await request('release',winner,{generation:granted.generation})).state.state,'available');
const next = (await request('claim',loser,{})).state;
assert.ok(next.mine);
assert.equal(next.generation,granted.generation+1);
assert.equal((await request('release',winner,{generation:granted.generation})).status,409);
assert.equal((await request('activity',winner,{generation:granted.generation,kind:'click',ageMs:0})).status,409);
assert.ok((await request('status',loser)).state.mine);
await request('release',loser,{generation:next.generation});
assert.equal((await request('status')).state.state,'available');
let workspaceHeaders;
if (process.env.MEMOED_JUDGE_TEST_CODE) {
  const invite = await fetch(judgeTestUrl(origin), { redirect: 'manual' });
  assert.equal(invite.status, 303);
  workspaceHeaders = { Cookie: invite.headers.get('set-cookie').split(';')[0] };
}
assert.equal((await fetch(origin)).status, 200);
assert.equal((await fetch(origin + '/workspace/', { headers: workspaceHeaders })).status, 200);

console.log(JSON.stringify({concurrentGrants:1,waitingBound:true,refreshSameDeadline:true,staleGenerationRejected:true,
  pollingDoesNotRenew:true,returnedAvailable:true,originalRoutesReachable:true},null,2));
