import assert from 'node:assert/strict';
import {getEventListeners} from 'node:events';
import {test} from 'node:test';
const protocol = await import('../src/chrome-goal-channel.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});
function setup(t, overrides = {}) {
  const origin = 'chrome-extension://' + 'a'.repeat(32);
  const received = [];
  const opener = {postMessage(data, target) { received.push({data,target}); }};
  const host = new EventTarget();
  Object.assign(host, {opener, top: host, self: host, isSecureContext: true, location: {protocol:'https:'}});
  const queued = [];
  const closed = [];
  const listener = protocol.listenForChromeGoal({host, extensionOrigin: origin,
    onReady: offer => queued.push(offer), onClose: result => closed.push(result),
    run: async () => ({status:'deferred',reason:'unavailable'}), ...overrides});
  t.after(() => listener.close());
  const challenge = received[0].data.challenge;
  assert.equal(received[0].target, origin);
  const body = {channel: protocol.GOAL_CHANNEL, type:'offer', challenge,
    nonce:crypto.randomUUID(), id:crypto.randomUUID(), deadline:Date.now()+30_000,
    question:'parking', excerpt:'Check parking before dawn', locale:'en'};
  const post = (data, props={}) => {
    host.dispatchEvent(Object.assign(new Event('message'), {origin, source: opener, data, ports: [], ...props}));
  };
  return {host, origin, opener, received, queued, closed, listener, body, post};
}

test('wrong origin, opener, document challenge or a transferred port cannot arm a run', async t => {
  const {origin,received,queued,listener,body,post} = setup(t);
  post(body,{origin:'https://other.test'});
  post(body,{source:{postMessage(){}}});
  post({...body,challenge:crypto.randomUUID()});
  post(body,{ports:[{}]});
  post({...body,cloudAi:true});
  assert.equal(queued.length,0);
  post(body);
  assert.equal(queued[0].id,body.id);
  post(body);
  post({...body,id:crypto.randomUUID()});
  assert.equal(queued.length,1);
  await listener.start();
  assert.equal(received.at(-1).data.id,body.id);
  assert.equal(received.at(-1).data.nonce,body.nonce);
  assert.equal(received.at(-1).data.result.status,'deferred');
  assert.equal(received.at(-1).target,origin);
});

test('ready without an offer expires after ten seconds and detaches the channel', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100_000});
  const {host,received,queued,closed,listener,body,post} = setup(t);
  t.mock.timers.tick(9_999);
  assert.equal(closed.length,0);
  t.mock.timers.tick(1);
  assert.deepEqual(closed,[{status:'deferred',reason:'offer_timeout'}]);
  assert.equal(getEventListeners(host,'message').length,0);
  assert.equal(getEventListeners(host,'pagehide').length,0);
  post(body);
  await listener.start();
  assert.equal(queued.length,0);
  assert.deepEqual(received.map(entry => entry.data.type),['ready']);
});

test('judge channel binds the response to the matching workspace opener origin', async t => {
  const workspace = 'https://memoed.app';
  const {body, received, queued, post, listener} = setup(t, {
    workspaceOrigin: workspace, channel: 'memoed-judge-local-v1',
  });
  const offer = {...body, channel: 'memoed-judge-local-v1'};
  post(offer, {origin: 'https://other.example'});
  assert.equal(queued.length, 0);
  assert.equal(received[1]?.target, workspace);
  post(offer, {origin: workspace});
  assert.equal(queued.length, 1);
  await listener.start();
  assert.equal(received.at(-1).target, workspace);
});

test('a timely offer replaces the handshake timer without extending the Goal deadline', async t => {
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval'],now:100_000});
  const {host,received,queued,closed,body,post} = setup(t);
  t.mock.timers.tick(9_999);
  post(body);
  post({...body,deadline:Date.now()+60_000});
  t.mock.timers.tick(1);
  assert.equal(queued.length,1);
  assert.equal(closed.length,0);
  t.mock.timers.tick(20_000);
  assert.deepEqual(closed,[undefined]);
  assert.equal(getEventListeners(host,'message').length,0);
  assert.deepEqual(received.map(entry => entry.data.type),['ready']);
});

test('a bound cancel aborts an active Goal and withholds a late result', async t => {
  let signal;
  let finish;
  const result = new Promise(resolve => {finish = resolve;});
  const {host,received,closed,listener,body,post} = setup(t,{
    run(_goal, activeSignal) { signal=activeSignal; return result; },
  });
  post(body);
  const active = listener.start();
  const cancel = {channel:body.channel,type:'cancel',challenge:body.challenge,id:body.id,nonce:body.nonce};
  post({...cancel,nonce:crypto.randomUUID()});
  assert.equal(signal.aborted,false);
  post(cancel);
  assert.equal(signal.aborted,true);
  assert.equal(getEventListeners(host,'message').length,0);
  assert.deepEqual(closed,[{status:'cancelled',reason:'cancelled'}]);
  finish({status:'answered',lines:['Late reading']});
  await active;
  assert.equal(received.length,2);
  assert.deepEqual(received.at(-1).data.result,{status:'cancelled',reason:'cancelled'});
});
