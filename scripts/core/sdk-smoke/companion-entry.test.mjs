import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const entry=fileURLToPath(new URL('../../../adapters/windows/companion/entry.mjs',import.meta.url));
const config=()=>({type:'initialize',firebaseConfig:{apiKey:'synthetic-key',appId:'1:123:web:synthetic',projectId:'synthetic-no-account'},appCheckToken:'synthetic-never-print-this',appCheckExpiresAtMs:Date.now()+60000,stopAtMs:Date.now()+50000});
const run=frames=>spawnSync(process.execPath,[entry],{input:frames.map(v=>JSON.stringify(v)+'\n').join(''),encoding:'utf8',timeout:5000,maxBuffer:16384});
test('the pinned official SDK child initializes from RAM, emits only its contract, and exits on EOF',()=>{
 const r=run([config()]);assert.equal(r.status,0);assert.equal(r.error,undefined);assert.equal(r.stderr,'');
 assert.deepEqual(JSON.parse(r.stdout),{type:'ready',protocol:'memoed-sdk-stdio@1',surface:'firebase_web',sdkVersion:'13.3.0',localApi:false,transportId:'node-sdk-stdio-v1'});
 assert(!r.stdout.includes('synthetic'));
});
test('expired or malformed initialization exits without echoing secrets or invoking any SDK operation',()=>{
 for(const invalid of [{...config(),stopAtMs:1},{...config(),extra:'private-data'}]){
  const r=run([invalid]);assert.equal(r.status,1);assert.equal(r.error,undefined);assert.equal(r.stdout,'');assert.equal(r.stderr,'');
 }
});
test('the companion cannot start a request beyond its original absolute stopAt',()=>{
 const c=config(),r=run([c,{type:'execute',effect:{kind:'measure_input',id:'bounded-1',request:{surface:'firebase_web',sdkVersion:'13.3.0',transportId:'node-sdk-stdio-v1',mode:'only_in_cloud',media:null,deadlineMs:c.stopAtMs+1}}}]);
 assert.equal(r.status,0);const frames=r.stdout.trim().split('\n').map(JSON.parse);assert.equal(frames.length,2);
 assert.deepEqual(frames[1],{type:'outcome',event:{type:'input_measurement_failed',effectId:'bounded-1',error:'deadline'}});assert.equal(r.stderr,'');
});
