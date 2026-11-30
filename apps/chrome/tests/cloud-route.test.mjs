import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openCompanion} from '../src/companion.ts';

const local = 'https://companion.test/';
const cloud = 'https://companion.test/cloud/';

function open(route, urls = {local, cloud}) {
  const messages = [];
  const results = [];
  const win = new EventTarget();
  const popup = {closed: false, postMessage(data, target) {messages.push({data, target});}};
  const opened = [];
  Object.assign(win, {setInterval, clearInterval, setTimeout, clearTimeout,
    open(target, name) {opened.push(target); assert.equal(name, '_blank'); return popup;}});
  Object.assign(globalThis, {MEMOED_JUDGE_WORKSPACE_ORIGIN:null,MEMOED_COMPANION_URL: urls.local, MEMOED_COMPANION_CLOUD_URL: urls.cloud, window: win});
  const goal = {id: crypto.randomUUID(), deadline: Date.now() + 40_000, question: 'parking', excerpt: 'Parking sign', locale: 'en'};
  const session = openCompanion(goal, result => results.push(result), route);
  const send = data => win.dispatchEvent(Object.assign(new Event('message'), {data, origin: 'https://companion.test', source: popup, ports: []}));
  return {goal, messages, results, opened, send, session,
    cleanup() {session.cancel(); delete globalThis.window; delete globalThis.MEMOED_COMPANION_URL; delete globalThis.MEMOED_COMPANION_CLOUD_URL;}};
}

test('the cloud route opens only the compiled cloud page and speaks only the cloud channel', () => {
  const peer = open('cloud');
  try {
    assert.deepEqual(peer.opened, [cloud]);
    const challenge = crypto.randomUUID();
    peer.send({channel: 'memoed-chrome-goal-v1', type: 'ready', challenge});
    assert.equal(peer.messages.length, 0, 'a local-channel ready cannot receive a cloud offer');
    peer.send({channel: 'memoed-chrome-cloud-goal-v1', type: 'ready', challenge});
    assert.equal(peer.messages.length, 1);
    assert.equal(peer.messages[0].data.channel, 'memoed-chrome-cloud-goal-v1');
    const {nonce, id} = peer.messages[0].data;
    peer.send({channel: 'memoed-chrome-goal-v1', type: 'result', challenge, id, nonce, result: {status: 'answered', lines: ['x']}});
    assert.equal(peer.results.length, 0, 'a local-channel result cannot settle a cloud Goal');
    peer.send({channel: 'memoed-chrome-cloud-goal-v1', type: 'result', challenge, id, nonce, result: {status: 'cancelled', reason: 'consent_withdrawn'}});
    assert.deepEqual(peer.results, [{status: 'cancelled', reason: 'consent_withdrawn'}]);
  } finally {peer.cleanup();}
});

test('the local route never opens the cloud page; a missing cloud URL means no cloud route', () => {
  const peer = open('local');
  try { assert.deepEqual(peer.opened, [local]); } finally {peer.cleanup();}
  assert.throws(() => open('cloud', {local, cloud: null}), /not_configured/);
  delete globalThis.window; delete globalThis.MEMOED_COMPANION_URL; delete globalThis.MEMOED_COMPANION_CLOUD_URL;
});
