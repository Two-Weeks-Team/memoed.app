import test from 'node:test';
import assert from 'node:assert/strict';
import {finishProof} from '../browser-journal/completion.mjs';
test('a proof is not PASS until cleanup has completed',async()=>{
 let complete;const order=[];
 const pending=finishProof({status:'PASS',checks:[{name:'original',pass:true}]},()=>new Promise(r=>{complete=r;order.push('cleanup-start');})).then(r=>{order.push('publish');return r;});
 assert.deepEqual(order,['cleanup-start']);complete();const report=await pending;
 assert.equal(report.status,'PASS');assert.equal(report.cleanup,'complete');assert.deepEqual(order,['cleanup-start','publish']);
});
test('blocked cleanup overrides PASS and preserves original assertions/failure',async()=>{
 const checks=[{name:'original',pass:true}];
 const failed=await finishProof({status:'PASS',checks},async()=>{throw Error('test cleanup blocked');});
 assert.equal(failed.status,'FAIL');assert.equal(failed.cleanup,'failed');assert.match(failed.cleanupError,/blocked/);assert.deepEqual(failed.checks,checks);
 const original=await finishProof({status:'FAIL',error:'original failure',checks},async()=>{throw Error('cleanup failed');});
 assert.equal(original.error,'original failure');assert.match(original.cleanupError,/cleanup failed/);
});
