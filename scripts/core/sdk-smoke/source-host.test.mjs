import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFileSync} from 'node:fs';
import * as hosts from '../../../adapters/web/runtime.mjs';

const source=JSON.parse(readFileSync(new URL('../../../fixtures/core/source-flow.json',import.meta.url),'utf8')).source;
const cli=fileURLToPath(new URL('../../../target/debug/'+(process.platform==='win32'?'memoed-cli.exe':'memoed-cli'),import.meta.url));
const core=request=>JSON.parse(execFileSync(cli,{input:JSON.stringify(request),timeout:5000,maxBuffer:4194304}));
function memoryJournal(){let saved=null;const claims=new Set(),outcomes=new Map();return {
 commit:async(expected,result)=>{if((saved?.state.revision??0)!==expected)return false;saved=structuredClone(result);return true;},
 load:async()=>structuredClone(saved),claim:async(id,revision)=>{if(saved.state.revision!==revision||saved.state.pending?.id!==id||claims.has(id))return false;claims.add(id);return true;},
 recordOutcome:async(effect,event)=>{outcomes.set(effect.id,structuredClone(event));},loadOutcome:async id=>structuredClone(outcomes.get(id)??null)
};}
function sourceHost(){
 const journal=memoryJournal(),executed=[];let current=null,deny=false;
 const ports={authority:async()=>{if(deny)throw new Error('STORE_LOCKED');return {ownerId:source.ownerId,sourceId:source.id,rowRevision:current?.rowRevision??0,contentRevision:current?.contentRevision??0,sourceEpoch:current?.sourceEpoch??source.sourceEpoch,deleted:false,observedAtMs:20};},
 execute:async effect=>{executed.push(effect);let receipt;
  if(effect.kind==='stage_original')receipt={kind:'original_staged',sha256:effect.original.sha256,bytes:effect.original.bytes,handle:effect.original.handle,receiptId:'synthetic-stage'};
  else if(effect.kind==='commit_source'){current=structuredClone(effect.source);receipt={kind:'source_committed',sourceSha256:effect.sourceSha256,outboxSha256:effect.outboxSha256,version:effect.outbox.version,receiptId:'synthetic-tx'};}
  else if(effect.kind==='apply_index')receipt={kind:'index_applied',projectionSha256:effect.projectionSha256,version:effect.version,receiptId:'synthetic-index',purgedScopes:effect.purgeScopes};
  else throw new Error('UNEXPECTED_SOURCE_IO');return {type:'receipt',effectId:effect.id,receipt};}};
 assert.equal(typeof hosts.createMemoedSource,'function','Source must share the journal pump');
 const runtime=hosts.createMemoedSource({core,ports,journal,clock:()=>20,clockDomain:'host-clock'});
 return {runtime,executed,deny:()=>{deny=true;},spec:{runId:'source-host',clockDomain:'host-clock',startedAtMs:10,stopAtMs:1000,mutation:{type:'ingest',source}}};
}
function transferHost(){
 const journal=memoryJournal(),executed=[];let runtime;
 const reference={sourceId:source.id,version:{rowRevision:1,contentRevision:1,sourceEpoch:3}};
 const intent={ownerId:source.ownerId,purpose:'share',selections:[{...reference,excerpt:null,includeOriginal:false}],collections:[{id:'c1',body:'선택한 공유본',sources:[reference]}]};
 const preview=core({schemaVersion:1,operation:'source_transfer_preview',intent,sources:[source]}).result;
 const ports={authority:async()=>({ownerId:source.ownerId,scopeDigest:preview.payloadSha256,consentEpoch:1,sourceVersions:preview.payload.sources,sync:false,share:true,cloudAi:false,revoked:false,observedAtMs:20,serverSequence:0}),
 execute:async effect=>{executed.push(effect);if(effect.kind==='cancel_operation')return {type:'cancellation_finished',effectId:effect.id};if(effect.kind!=='dispatch_transfer')throw new Error('UNEXPECTED_TRANSFER_IO');return {type:'handoff_accepted',effectId:effect.id,payloadSha256:effect.payloadSha256,receiptId:'synthetic-OS-receipt'};}};
 assert.equal(typeof hosts.createMemoedTransfer,'function','Transfer must share the journal pump');
 runtime=hosts.createMemoedTransfer({core,ports,journal,clock:()=>20,clockDomain:'host-clock'});
 return {runtime,ports,executed,spec:{runId:'transfer-host',clockDomain:'host-clock',startedAtMs:10,stopAtMs:1000,consentEpoch:1,intent,sources:[source],reviewedSha256:preview.payloadSha256}};
}
test('the shared Source facade executes Core original/TX/index stages and shows the final view',async()=>{
 const h=sourceHost();await h.runtime.start(h.spec);await h.runtime.run();assert.deepEqual(h.executed.map(e=>e.kind),['stage_original','commit_source','apply_index']);assert.equal(h.runtime.view.phase,'complete');assert.equal(h.runtime.view.saved,true);assert.equal(h.runtime.view.indexed,true);
});
test('a locked Source authority fails closed through Core without throwing a schema error',async()=>{
 const h=sourceHost();await h.runtime.start(h.spec);h.deny();await h.runtime.run();assert.equal(h.runtime.view.phase,'invalidated');assert.equal(h.executed.length,0);
});
test('the shared Transfer facade publishes an exact receipt and never labels it delivered',async()=>{
 const h=transferHost();await h.runtime.start(h.spec);await h.runtime.run();assert.equal(h.runtime.view.phase,'handed_off');assert.equal(h.runtime.view.delivered,false);assert.equal(h.executed.length,1);
});
test('a late transfer receipt remains observable after cancellation without another dispatch',async()=>{
 const h=transferHost();let finish,entered;const began=new Promise(resolve=>{entered=resolve;});const original=h.ports.execute;
 h.ports.execute=async(effect,context)=>{if(effect.kind!=='dispatch_transfer')return original(effect,context);h.executed.push(effect);entered();return new Promise(resolve=>{finish=()=>resolve({type:'handoff_accepted',effectId:effect.id,payloadSha256:effect.payloadSha256,receiptId:'late-synthetic-receipt'});});};
 await h.runtime.start(h.spec);const pending=h.runtime.step();await began;await h.runtime.cancel();assert.equal(h.runtime.view.phase,'unknown');finish();await pending;
 assert.equal(h.runtime.view.phase,'handed_off');assert.equal(h.runtime.view.current,false);assert.equal(h.executed.filter(e=>e.kind==='dispatch_transfer').length,1);
});
