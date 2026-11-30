import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openCompanion} from '../src/companion.ts';

const origin = 'https://companion.test';
const url = origin + '/memoed';
const channel = 'memoed-chrome-goal-v1';

function opened() {
  const messages = [];
  const results = [];
  const win = new EventTarget();
  const popup = {closed:false,postMessage(data,target) {messages.push({data,target});}};
  const id = crypto.randomUUID();
  const challenge = crypto.randomUUID();
  const draft = {id, deadline:Date.now()+40_000, question:'parking', excerpt:'Parking sign', locale:'en'};
  Object.assign(win,{
    setInterval,clearInterval,setTimeout,clearTimeout,
    open(target,name) {assert.equal(target,url); assert.equal(name,'_blank'); return popup;},
  });
  Object.assign(globalThis,{MEMOED_COMPANION_URL:url,MEMOED_JUDGE_WORKSPACE_ORIGIN:null,window:win});
  const session = openCompanion(draft,result => results.push(result));
  const ready = {channel,type:'ready',challenge};
  function send(data,delta={}) {
    win.dispatchEvent(Object.assign(new Event('message'),{data,origin,source:popup,ports:[],...delta}));
  }
  return {id,challenge,messages,results,ready,session,send,
    cleanup() {session.cancel();delete globalThis.window;delete globalThis.MEMOED_COMPANION_URL;delete globalThis.MEMOED_JUDGE_WORKSPACE_ORIGIN;}};
}

test('posted Goal and return are bound to exact origin, window, nonce and challenge', () => {
  const peer = opened();
  try {
    peer.send(peer.ready,{origin:'https://other.test'});
    peer.send(peer.ready,{source:{}});
    peer.send(peer.ready,{ports:[{}]});
    assert.equal(peer.messages.length,0);
    peer.send(peer.ready);
    assert.equal(peer.messages.length,1);
    const [{data,target}] = peer.messages;
    assert.equal(target,origin);
    assert.equal(data.question,'parking');
    assert.equal(data.id,peer.id);
    const answer = {channel,type:'result',challenge:peer.challenge,id:peer.id,nonce:data.nonce,
      result:{status:'answered',lines:['Checked reading']}};
    peer.send({...answer,nonce:crypto.randomUUID()});
    peer.send({...answer,id:crypto.randomUUID()});
    peer.send({...answer,challenge:crypto.randomUUID()});
    peer.send({...answer,token:'not accepted'});
    peer.send(answer,{source:{}});
    assert.deepEqual(peer.results,[]);
    peer.send(answer);
    peer.send(answer);
    assert.deepEqual(peer.results,[answer.result]);
  } finally {peer.cleanup();}
});

test('a changed companion document ends the current Goal without posting a second offer', () => {
  const peer = opened();
  try {
    peer.send(peer.ready);
    peer.send(peer.ready);
    peer.send({...peer.ready,challenge:crypto.randomUUID()});
    assert.deepEqual(peer.results,[{status:'deferred',reason:'companion_changed'}]);
    assert.equal(peer.messages.length,1);
  } finally {peer.cleanup();}
});
