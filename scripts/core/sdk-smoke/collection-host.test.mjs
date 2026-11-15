import test from 'node:test';import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';import {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';
import * as hosts from '../../../adapters/web/runtime.mjs';
const fixture=JSON.parse(readFileSync(new URL('../../../fixtures/core/collection.json',import.meta.url),'utf8'));
const cli=fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url));
const core=request=>JSON.parse(execFileSync(cli,{input:JSON.stringify(request),timeout:5000,maxBuffer:4194304}));
function setup(){
 let saved=null,now=1000,deny=false;const claims=new Set(),outcomes=[],executed=[];
 const journal={commit:async(expected,result)=>{assert.equal(result.state.revision,expected+1);if((saved?.state.revision??0)!==expected)return false;saved=structuredClone(result);return true;},
 load:async()=>structuredClone(saved),claim:async(id,revision)=>{if(saved.state.revision!==revision||saved.state.pending?.id!==id||claims.has(id))return false;claims.add(id);return true;},recordOutcome:async(effect,event)=>{outcomes.push({effect,event});},loadOutcome:async(id,kind)=>outcomes.find(o=>o.effect.id===id&&o.effect.kind===kind)?.event??null};
 const ports={authority:async()=>{if(deny)throw new Error('OS_PERMISSION_QUERY_FAILED');return {ownerId:fixture.spec.ownerId,scopeDigest:fixture.spec.scopeDigest,permissionEpoch:1,targets:fixture.spec.targets,audioAllowed:true,imagesAllowed:true,eventsAllowed:true,observedAtMs:now,revoked:false};},
 execute:async effect=>{executed.push(effect);if(!['start_acquisition','stop_acquisition','store_context'].includes(effect.kind))throw new Error('UNEXPECTED_OS_EFFECT');return {type:'command_completed',effectId:effect.id,success:true,receiptId:'synthetic-receipt-'+effect.id};}};
 assert.equal(typeof hosts.createMemoedCollection,'function','collection must use the same thin outbox host');
 const make=(extra={})=>hosts.createMemoedCollection({core,ports,journal,clock:()=>now,clockDomain:fixture.spec.clockDomain,...extra});
 return {runtime:make(),make,journal,ports,outcomes,executed,setNow:t=>{now=t;},deny:()=>{deny=true;}};
}
test('shared collection facade has no early capture and accepts an in-window late frame before sealing',async()=>{
 const h=setup(),r=h.runtime;await r.start(fixture.spec);await r.run();assert.equal(h.executed.length,0);
 h.setNow(2000);await r.send({type:'tick'});await r.run();assert.equal(r.view.phase,'active');
 let releaseFrame,entered;const began=new Promise(resolve=>{entered=resolve;});const original=h.ports.execute;
 h.ports.execute=async effect=>{if(effect.kind!=='capture_frame')return original(effect);h.executed.push(effect);entered();return new Promise(resolve=>{releaseFrame=()=>resolve({type:'frame_received',effectId:effect.id,asset:{assetId:'synthetic-frame',handle:'protected-synthetic-frame',sha256:'a'.repeat(64),bytes:1024,mimeType:'image/png',timing:{rawClockDomain:'os-frames',rawTicks:'12345',rawUnit:'ns',mappingId:'synthetic-map',mappedClockDomain:'host-monotonic',verified:true,lowerMs:2250,upperMs:2251}}});});};
 h.setNow(2200);await r.send({type:'request_frame',targetId:'synthetic-window'});const pending=r.step();await began;
 h.setNow(2500);await r.send({type:'release'});assert.equal(r.view.collecting,false);
 h.setNow(2600);releaseFrame();await pending;assert.equal(r.state.images.length,1,'Core must evaluate a late OS outcome while stop is pending');
 await r.run();assert.equal(r.view.phase,'saved');assert.equal(r.view.saved,true);
 assert.equal(h.executed.filter(e=>e.kind==='start_acquisition').length,1);
 const store=h.executed.find(e=>e.kind==='store_context');assert.equal(store.manifest.images[0].asset.assetId,'synthetic-frame');assert.equal(h.outcomes.length,4);
 assert.equal(createHash('sha256').update(store.manifestJson,'utf8').digest('hex'),store.manifestSha256);assert.deepEqual(JSON.parse(store.manifestJson),store.manifest);
});
test('collection authority query failure closes the gate through Core and never starts another acquisition',async()=>{
 const h=setup(),r=h.runtime;await r.start(fixture.spec);h.setNow(2000);await r.send({type:'tick'});await r.run();
 h.deny();h.setNow(2100);await r.send({type:'tick'});assert.equal(r.view.collecting,false);assert.equal(r.state.reason,'permission_changed');
 await r.run();assert.equal(r.view.phase,'saved');assert.equal(h.executed.filter(e=>e.kind==='start_acquisition').length,1);
});
test('collection restart closes the old interval and stops the old sensor token without replaying start',async()=>{
 const h=setup();await h.runtime.start(fixture.spec);h.setNow(2000);await h.runtime.send({type:'tick'});await h.runtime.run();
 h.setNow(5000);const restored=h.make();await restored.restore(fixture.spec.runId);await restored.run();
 assert.equal(restored.view.phase,'saved');assert.equal(restored.state.endedAtMs,2000);assert.equal(h.executed.filter(e=>e.kind==='start_acquisition').length,1);
});
test('refresh in the same live collection keeps acquisition active until explicit release',async()=>{
 const h=setup(),r=h.runtime;await r.start(fixture.spec);h.setNow(2000);await r.send({type:'tick'});await r.run();
 h.setNow(2500);await r.refresh();assert.equal(r.view.phase,'active');assert.equal(r.state.endedAtMs,null);
 assert.equal(h.executed.filter(e=>e.kind==='stop_acquisition').length,0);
 h.setNow(3000);await r.send({type:'release'});await r.run();assert.equal(r.view.phase,'saved');assert.equal(r.state.endedAtMs,3000);
});
test('a collection host requires an explicit monotonic clock before creating a session',()=>{
 const h=setup();assert.throws(()=>hosts.createMemoedCollection({core,ports:h.ports,journal:h.journal,clockDomain:fixture.spec.clockDomain}),/MONOTONIC_CLOCK_REQUIRED/);
});

test('the collection facade supplies its actual new clock origin on restore and rejects an unrelated start scope',async()=>{
 const h=setup();await h.runtime.start(fixture.spec);h.setNow(2000);await h.runtime.send({type:'tick'});await h.runtime.run();
 h.setNow(10);const restored=h.make({clockDomain:'next-browser-origin'});await restored.restore(fixture.spec.runId);await restored.run();
 assert.equal(restored.view.phase,'saved');assert.equal(restored.view.clockDomain,'next-browser-origin');assert.equal(restored.state.spec.clockDomain,fixture.spec.clockDomain);
 assert.equal(h.executed.filter(e=>e.kind==='start_acquisition').length,1);
 const another=setup();await assert.rejects(another.make({clockDomain:'other-origin'}).start(fixture.spec),/invalid_field/);
});
test('OS stop ACK waits in Core while an in-window frame outcome is still being durably recorded',async()=>{
 const h=setup(),r=h.runtime;await r.start(fixture.spec);h.setNow(2000);await r.send({type:'tick'});await r.run();
 let finishFrame,recording,releaseRecord;
 const entered=new Promise(resolve=>{recording=resolve;}),gate=new Promise(resolve=>{releaseRecord=resolve;});
 const execute=h.ports.execute,record=h.journal.recordOutcome;
 h.ports.execute=async effect=>effect.kind==='capture_frame'?new Promise(resolve=>{h.executed.push(effect);finishFrame=()=>resolve({type:'frame_received',effectId:effect.id,asset:{...JSON.parse(JSON.stringify(fixture.frameAsset)),timing:{...fixture.frameAsset.timing,lowerMs:2300,upperMs:2300}}});}):execute(effect);
 h.journal.recordOutcome=async(effect,event)=>{if(effect.kind==='capture_frame'){recording();await gate;}return record(effect,event);};
 h.setNow(2200);await r.send({type:'request_frame',targetId:'synthetic-window'});const pending=r.step();
 while(!finishFrame)await new Promise(resolve=>setImmediate(resolve));
 h.setNow(2500);await r.send({type:'release'});h.setNow(2600);finishFrame();await entered;
 await r.run();assert.equal(r.view.phase,'draining','Core must not seal a snapshot before the pending frame outcome is evaluated');
 assert.equal(r.view.collecting,false);assert.equal(r.state.images.length,0);
 releaseRecord();await pending;await r.run();
 assert.equal(r.view.phase,'saved');assert.equal(r.state.images.length,1);assert.equal(h.outcomes.length,4);
});
