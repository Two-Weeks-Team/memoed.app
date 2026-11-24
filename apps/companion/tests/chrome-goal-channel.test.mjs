import assert from 'node:assert/strict';
import {test} from 'node:test';
const protocol = await import('../src/chrome-goal-channel.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});
test('wrong origin, opener, document challenge or a transferred port cannot arm a run', async () => {
  assert.equal(typeof protocol.listenForChromeGoal, 'function', 'the HTTPS document must register a bound goal listener');
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const received = [];
  const opener = {postMessage(data, target) { received.push({data,target}); }};
  const host = new EventTarget();
  Object.assign(host, {opener, top: host, self: host, isSecureContext: true, location: {protocol:'https:'}});
  let queued;
  const listener = protocol.listenForChromeGoal({host, extensionOrigin: origin, onReady: offer => {queued=offer;}, run: async()=>({status:'deferred',reason:'unavailable'})});
  const challenge = received[0].data.challenge;
  assert.equal(received[0].target, origin);
  const body = {channel: protocol.GOAL_CHANNEL, type:'offer', challenge,
    nonce:crypto.randomUUID(), id:crypto.randomUUID(), deadline:Date.now()+30_000,
    question:'parking', excerpt:'Check parking before dawn', locale:'en'};
  const post = (data, props={}) => {
    host.dispatchEvent(Object.assign(new Event('message'), {origin, source: opener, data, ports: [], ...props}));
  };
  post(body,{origin:'https://other.test'});
  post(body,{source:{postMessage(){}}});
  post({...body,challenge:crypto.randomUUID()});
  post(body,{ports:[{}]});
  post({...body,cloudAi:true});
  assert.equal(queued,undefined);
  post(body);
  assert.equal(queued.id,body.id);
  post({...body,id:crypto.randomUUID()});
  assert.equal(queued.id,body.id);
  await listener.start();
  assert.equal(received.at(-1).data.id,body.id);
  assert.equal(received.at(-1).data.nonce,body.nonce);
  assert.equal(received.at(-1).data.result.status,'deferred');
  assert.equal(received.at(-1).target,origin);
  listener.close();
});
