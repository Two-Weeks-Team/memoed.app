import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCandidate,remaining,withCoreDeadline,boundedCleanup} from './contract.mjs';
test('truncated and non-STOP provider responses never reach Rust',()=>{
 assert.throws(()=>parseCandidate({candidates:[{finishReason:'MAX_TOKENS'}]},'{"placeId":"sokcho"'),/INCOMPLETE/);
 assert.throws(()=>parseCandidate({candidates:[]},'{}'),/INCOMPLETE/);
});
test('future-plan extraction is a strict candidate, never visit authority',()=>{
 const response={candidates:[{finishReason:'STOP'}]};
 assert.deepEqual(parseCandidate(response,'{"placeId":"sokcho","intent":"future_plan"}'),{placeId:'sokcho',intent:'future_plan'});
 assert.throws(()=>parseCandidate(response,'{"placeId":"sokcho","intent":"future_plan","visited":true}'),/CANDIDATE/);
 assert.throws(()=>parseCandidate(response,'{"placeId":"gangmun","intent":"future_plan"}'),/CANDIDATE/);
});
test('deadline uses the earliest stop and never accepts an expired stop',()=>{
 assert.equal(remaining('2026-11-13T01:00:00Z',Date.parse('2026-11-13T00:00:45Z'),Date.parse('2026-11-13T00:00:00Z')),45000);
 assert.throws(()=>remaining('bad',1,0),/DEADLINE/);
 assert.throws(()=>remaining('2026-11-13T00:00:00Z',200,Date.parse('2026-11-13T00:00:00Z')),/DEADLINE/);
});
test('44-second SDK completion cannot become PASS after six one-second core steps',()=>{
 let clock=44000,accepted=false;
 const options={stopAt:'1970-01-01T00:01:00Z',deadlineAt:45000,now:()=>clock};
 assert.throws(()=>{
  for(let i=0;i<6;i++){
   const result=withCoreDeadline(()=>{clock+=1000;return {ok:true};},options);
   assert.equal(result.ok,true);
  }
  accepted=true;
 },/DEADLINE/);
 assert.equal(accepted,false);
});
test('core execution uses remaining budget and rejects expiry before entry',()=>{
 let clock=44000;
 const options={stopAt:'1970-01-01T00:01:00Z',deadlineAt:45000,now:()=>clock};
 assert.equal(withCoreDeadline(timeout=>{assert.equal(timeout,1000);clock+=500;return 'result';},options),'result');
 clock=45000;let executed=false;
 assert.throws(()=>withCoreDeadline(()=>{executed=true;},options),/DEADLINE/);assert.equal(executed,false);
});
test('cleanup completion and timeout are separate bounded outcomes',async()=>{
 assert.equal(await boundedCleanup(async()=> 'deleted',100),'deleted');
 await assert.rejects(boundedCleanup(()=>new Promise(()=>{}),5),/CLEANUP_TIMEOUT/);
});
