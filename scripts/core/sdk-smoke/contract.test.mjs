import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCandidate,remaining} from './contract.mjs';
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
