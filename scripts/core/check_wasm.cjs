const fs=require('node:fs');
const assert=require('node:assert/strict');
const {process_bytes}=require('../../adapters/web/pkg/memoed_wasm.js');
const cases=JSON.parse(fs.readFileSync('fixtures/core/vectors.json','utf8'));
for (const c of cases) {
 const input=new TextEncoder().encode(JSON.stringify(c.input));
 const original=input.slice();
 const result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(process_bytes(input)));
 assert.deepEqual(result,c.expected,c.id);assert.deepEqual(input,original);
}
const parse=input=>JSON.parse(new TextDecoder().decode(process_bytes(input)));
assert.equal(parse(new Uint8Array([255])).error.code,'invalid_utf8');
assert.equal(parse(new Uint8Array(4*1024*1024+1)).error.code,'input_too_large');
const {createMemoedCore}=require('../../adapters/web/memoed.ts');
const host=createMemoedCore({process_bytes});
assert.equal(host({schemaVersion:1,operation:'check_answer',records:[],claim:{placeId:'gangmun',visited:false,sources:[]}}).result.status,'insufficient_evidence');
assert.throws(()=>host({schemaVersion:1,operation:'audio_gate',wav:'x'.repeat(4*1024*1024)}),RangeError);
console.log(`${cases.length} shared vectors + UTF8/size/immutability/JS wrapper: actual WASM in Node PASS`);
