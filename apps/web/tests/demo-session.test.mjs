import assert from 'node:assert/strict';
import test from 'node:test';
import { createDemoRoomPolicy } from '../worker/demo-room.js';

const tab = 'tab-1';
const other = 'tab-2';

function harness() {
  let time = 0;
  let state;
  let token = 0;
  const store = {
    read: () => state,
    write(next) {
      if (store.failReady && next.lease === null && !next.resetting) throw new Error('reset incomplete');
      state = structuredClone(next);
    },
  };
  const options = { now: () => time, randomToken: () => `secret-${++token}`, store, seedRevision: 'seed' };
  const policy = createDemoRoomPolicy(options);
  const claim = (tabId = tab) => policy.claim({ tabId }).token;
  return { claim, policy, store, set: (value) => { time = value; }, cold: () => createDemoRoomPolicy(options) };
}

test('grants one lease, preserves it after reconnect, and gives a public waiting bound', () => {
  const { claim, policy, cold } = harness();
  const token = claim();
  assert.ok(token);
  assert.equal(policy.claim({tabId:other}).token, undefined);
  const mine = cold().status({token,tabId:tab});
  assert.ok(mine.mine);
  assert.equal(mine.hardEndsAt, 600_000);
  const waiting = policy.status({token,tabId:other});
  assert.equal(waiting.mine, false);
  assert.equal(waiting.hardEndsAt, 600_000);
  assert.equal(waiting.generation, undefined);
  assert.ok(!JSON.stringify(waiting).includes('secret'));
});

test('status polling never renews idle; exactly 60+10 seconds', () => {
  const { claim, policy, set } = harness();
  const token = claim();
  const identity = { token, tabId: tab, generation: 1 };
  set(59_999);
  assert.equal(policy.status(identity).state, 'active');
  set(60_000);
  assert.equal(policy.status(identity).state, 'warning');
  set(69_999);
  assert.equal(policy.status(identity).state, 'warning');
  set(70_000);
  assert.equal(policy.status(identity).state, 'available');
  assert.equal(policy.activity(identity, {kind:'pointerdown',ageMs:0}).accepted, false);
});

test('only supported fresh activity cancels warning; 600 second cap is fixed', () => {
  const { claim, policy, set } = harness();
  const identity = { token: claim(), tabId: tab, generation: 1 };
  set(60_500);
  assert.equal(policy.activity(identity, {kind:'heartbeat',ageMs:0}).accepted, false);
  assert.equal(policy.activity({...identity,tabId:other}, {kind:'click',ageMs:0}).accepted, false);
  assert.equal(policy.activity(identity, {kind:'click',ageMs:4_001}).accepted, false);
  assert.equal(policy.activity(identity, {kind:'click',ageMs:500}).accepted, true);
  assert.equal(policy.status(identity).idleWarnAt, 120_000);
  for (let time=100_000; time<600_000; time+=50_000) {
    set(time);
    assert.equal(policy.activity(identity,{kind:'keydown',ageMs:0}).accepted,true);
  }
  set(599_999);
  assert.equal(policy.status(identity).hardEndsAt,600_000);
  assert.equal(policy.status(identity).state,'active');
  set(600_000);
  assert.equal(policy.status(identity).state,'available');
});

test('stale activity, wrong tokens and duplicate release cannot change the next generation', () => {
  const { claim, policy } = harness();
  const before = {token:claim(), tabId:tab, generation:1};
  assert.equal(policy.release(before).accepted,true);
  const after = {token:claim(other), tabId:other, generation:2};
  assert.ok(policy.status(after).mine);
  assert.equal(policy.release(before).accepted,false);
  assert.equal(policy.activity({...after, generation:1},{kind:'click',ageMs:0}).accepted,false);
  assert.equal(policy.release({...after, token:'forged'}).accepted,false);
  assert.ok(policy.status(after).mine);
});

test('reset failure refuses all claims until the persisted generation reset succeeds', () => {
  const { claim, policy, cold, set, store } = harness();
  const identity = {token:claim(), tabId:tab, generation:1};
  store.failReady = true;
  assert.equal(policy.release(identity).state,'resetting');
  assert.equal(cold().claim({tabId:other}).token,undefined);
  store.failReady = false;
  set(1_000);
  assert.equal(cold().claim({tabId:other}).snapshot.generation,2);
});
