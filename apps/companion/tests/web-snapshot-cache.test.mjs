/** Synthetic clock/proof regression; no account, network or provider. */
import assert from 'node:assert/strict';
import test from 'node:test';
import {createDeviceKeyPair,deviceKey,createWebAuthority,keyIdOf} from '../src/cloud/web-authority.ts';

async function fixture() {
 const key=await deviceKey(await createDeviceKeyPair()),keyId=await keyIdOf(key.publicKey);
 let wall=Date.now(),mono=0,allowed=true,old=0,gate=null;
 const sent=[];let checked=0;
 const authority=createWebAuthority({ownerId:'owner',workspaceId:'workspace',sessionId:'session',key,
  clock:()=>wall,monotonic:()=>mono,credentials:async()=>({idToken:'synthetic',appCheck:'synthetic'}),
  requireCurrent:()=>{checked++;if(!allowed)throw Error('consent_withdrawn');},
  send:async(path,body)=>{const c=JSON.parse(body);sent.push(c.operation);
   if(c.operation==='issue_device_challenge')return JSON.stringify({result:{issuedAtMs:wall,expiresAtMs:wall+30_000,generation:1,nonce:'n'.repeat(43),keyId}});
   if(c.operation==='snapshot'){const result={observedAtMs:wall-old,scopeId:c.scopeId,sourceVersions:[{revision:1}]};if(gate)await gate;return JSON.stringify({result});}
   if(c.operation==='question_verify_measurement')return JSON.stringify({result:{verified:true,runId:c.runId,scopeDigest:c.scopeDigest,effectId:c.effectId}});
   return JSON.stringify({result:{status:'released'}});
  }});
 const snapshot={operation:'snapshot',workspaceId:'workspace',scopeId:'scope',runId:'run'};
 return {authority,snapshot,sent,advance(ms){wall+=ms;mono+=ms;},wall(ms){wall+=ms;},mono(ms){mono+=ms;},old(ms){old=ms;},allow(v){allowed=v;},gate(p){gate=p;},get checked(){return checked;}};
}

test('adjacent authority reads reuse a checked scope without allowing caller mutation or bypassing consent',async()=>{
 const f=await fixture();const a=await f.authority.submit(f.snapshot);a.sourceVersions[0].revision=99;
 const b=await f.authority.submit(f.snapshot);assert.equal(b.sourceVersions[0].revision,1);
 assert.equal(f.sent.filter(v=>v==='snapshot').length,1,'no duplicate signed snapshot round trip');
 f.allow(false);await assert.rejects(f.authority.submit(f.snapshot),/consent_withdrawn/);
});

test('five-second monotonic bound and 25-second observation bound expire cached reads',async()=>{
 for(const change of [f=>f.advance(5_000),f=>f.mono(-1),f=>f.wall(-1),f=>{f.old(21_000);f.advance(5_000);}]){
  const f=await fixture();await f.authority.submit(f.snapshot);change(f);await f.authority.submit(f.snapshot);
  assert.equal(f.sent.filter(v=>v==='snapshot').length,2);
 }
 const f=await fixture();f.old(24_999);await f.authority.submit(f.snapshot);f.advance(2);await f.authority.submit(f.snapshot);
 assert.equal(f.sent.filter(v=>v==='snapshot').length,2,'observation may not age beyond the narrower bound');
});

test('a different question and successful or refused mutations require a new snapshot',async()=>{
 const f=await fixture();await f.authority.submit(f.snapshot);
 await f.authority.submit({...f.snapshot,runId:'other',scopeId:'other'});assert.equal(f.sent.filter(v=>v==='snapshot').length,2);
 await f.authority.submit({operation:'release',workspaceId:'workspace'});await f.authority.submit(f.snapshot);
 assert.equal(f.sent.filter(v=>v==='snapshot').length,3);
 f.allow(false);await assert.rejects(f.authority.submit({operation:'release',workspaceId:'workspace'}),/consent_withdrawn/);
 f.allow(true);await f.authority.submit(f.snapshot);assert.equal(f.sent.filter(v=>v==='snapshot').length,4);
 await f.authority.verify({operation:'question_verify_measurement',workspaceId:'workspace',runId:'run',scopeDigest:'digest',effectId:'effect'});
 await f.authority.submit(f.snapshot);assert.equal(f.sent.filter(v=>v==='snapshot').length,5);
});

test('a snapshot overlapping a mutation cannot seed a later cache hit',async()=>{
 const f=await fixture();let release;const gate=new Promise(r=>release=r);f.gate(gate);
 const pending=f.authority.submit(f.snapshot);while(!f.sent.includes('snapshot'))await new Promise(r=>setImmediate(r));
 await f.authority.submit({operation:'release',workspaceId:'workspace'});release();await pending;f.gate(null);
 await f.authority.submit(f.snapshot);assert.equal(f.sent.filter(v=>v==='snapshot').length,2);
});
