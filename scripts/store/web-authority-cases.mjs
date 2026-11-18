// Actual WebCrypto/IndexedDB with synthetic Core effects; no server or capture.
import {snapshot} from './web-initialization-cases.mjs';
const ownerId='owner-synthetic',encoder=new TextEncoder(),decoder=new TextDecoder();
const check=(value,message)=>{if(!value)throw Error(message);};
const authority=(sequence,tombstones=[])=>({schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence,tombstones});
export async function authorityCases(){
 const {openProtectedStore}=await import('/adapters/web/store/protected-store.mjs');
 const vectors=await fetch('/target/store-vectors.json').then(r=>r.json()),results=[];
 async function test(name,body){
  const database='memoed-authority-'+crypto.randomUUID();let store;
  try{
   store=await openProtectedStore({database,ownerId});await store.recover(authority(2));
   for(const index of [0,5])for(const step of vectors.scenarios[index].steps)await store.execute(step.prepared.effect,{sourceId:vectors.scenarios[index].begin.state.source.id,generation:1,originalBytes:encoder.encode(vectors.originalText)});
   results.push({name,passed:true,...await body(store,database)});
  }catch(error){results.push({name,passed:false,error:String(error),evidence:error.evidence});}
  finally{store?.close();await new Promise((resolve,reject)=>{const q=indexedDB.deleteDatabase(database);q.onsuccess=resolve;q.onerror=()=>reject(q.error);q.onblocked=()=>reject(Error('AUTHORITY_DATABASE_STILL_OPEN'));});}
 }
 for(const value of [null,false,0,-1,1.5,'1',9007199254740992])await test('invalid provided rowRevision '+JSON.stringify(value)+' leaves durable state unchanged',async(store,database)=>{
  const before=await snapshot(database,ownerId),input=authority(100,[{sourceId:'source-delete',sourceEpoch:999,rowRevision:1},{sourceId:'source-synthetic',sourceEpoch:999,rowRevision:value}]);let rejected=false;
  try{await store.recover(input);}catch{rejected=true;}
  const after=await snapshot(database,ownerId),evidence={rejected,unchanged:JSON.stringify(before)===JSON.stringify(after)};
  try{check(rejected,'invalid optional field accepted');check(evidence.unchanged,'invalid snapshot changed ciphertext, nonce ledger or recovery metadata');await store.recover(authority(3));check(decoder.decode(await store.original('source-synthetic'))===vectors.originalText,'invalid snapshot purged original');}catch(error){error.evidence=evidence;throw error;}
  return {...evidence,lowerSequenceAccepted:true};
 });
 await test('omitted rowRevision defaults to one',async(store)=>{await store.recover(authority(3,[{sourceId:'source-unknown',sourceEpoch:1}]));check((await store.tombstone('source-unknown')).rowRevision===1,'omission lost default');check(decoder.decode(await store.original('source-synthetic'))===vectors.originalText,'unrelated source purged');return {defaultRevision:1};});
 for(const {eraseCount,legacy} of [{eraseCount:1},{eraseCount:2},{eraseCount:1,legacy:true}])await test(legacy?'C3 exact replay preserves the legacy erase barrier':`C3 identical authority recovers after ${eraseCount} full deletes`,async(store,database)=>{
  const sourceId='source-c3';
  const item={sourceId,sourceEpoch:2,rowRevision:legacy?1:7};
  const accepted=authority(3,[item]);
  async function reject(operation,code){
   try{await operation();}catch(error){check(error.message===code,`expected ${code}, got ${error}`);return;}
   throw Error(`expected ${code}`);
  }
  const scenario=vectors.c3Ingest,original=encoder.encode(vectors.originalText);
  if(legacy){
   // Keep the completed snapshot metadata and let the Store write an authentic
   // local tombstone with the same shape as the marker left by the old erase.
   await store.recover(accepted);
   const db=await new Promise((resolve,reject)=>{const request=indexedDB.open(database);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
   try{await new Promise((resolve,reject)=>{const tx=db.transaction('records','readwrite');tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);tx.objectStore('records').delete([ownerId,'tombstone',sourceId]);});}
   finally{db.close();}
  }
  const journal=store.journal(scenario.name,sourceId,1);
  check(await journal.commit(0,scenario.begin),'old generation has persisted work');
  for(const step of scenario.steps)await store.execute(step.prepared.effect,{sourceId,generation:1,originalBytes:original});
  check((await store.projections()).length===3,'fixture was searchable before deletion');
  if(!legacy)await store.recover(accepted);
  const marker=legacy?{contentRevision:1,rowRevision:2,serverSequence:null,sourceEpoch:3,sourceId}:await store.tombstone(sourceId);
  if(!legacy)check(marker.sourceEpoch===2&&marker.rowRevision===7&&marker.serverSequence===3,'server marker setup');
  for(let generation=2;generation<=eraseCount+1;generation++){
   check((await store.deleteAll()).generation===generation,'erase increments generation');
  }
  const erasedMarker=await store.tombstone(sourceId);
  store.close();
  const reopened=await openProtectedStore({database,ownerId});
  try{
   await reject(()=>reopened.projections(),'SEARCH_NOT_READY');
   await reject(()=>reopened.recover(authority(2)),'STALE_AUTHORITY');
   await reject(()=>reopened.recover(authority(3,[{...item,rowRevision:8}])),'AUTHORITY_SNAPSHOT_CONFLICT');
   try{await reopened.recover(accepted);}catch(error){error.evidence={marker,erasedMarker};throw error;}
   check(JSON.stringify(erasedMarker)===JSON.stringify(marker),'erase changed existing tombstone');
   check(JSON.stringify(await reopened.tombstone(sourceId))===JSON.stringify(marker),'recovery changed existing tombstone');
   check(await reopened.source(sourceId)===null,'source resurrected');
   check(await reopened.stagedOriginal('original-c3')===null,'original resurrected');
   check((await reopened.projections()).length===0,'projection resurrected');
   const generation=eraseCount+1;
   await reject(()=>reopened.journal(scenario.name,sourceId,1).load(scenario.name),'STALE_WORK_GENERATION');
   check(await reopened.journal(scenario.name,sourceId,generation).load(scenario.name)===null,'old journal resurrected');
   await reject(()=>reopened.putOriginal({sourceId,handle:'late-original',bytes:original}),'SOURCE_REMOVED');
   for(const step of vectors.scenarios[7].steps)await reopened.execute(step.prepared.effect,{sourceId:'source-revoke',generation,originalBytes:original});
   check((await reopened.projections()).map(row=>row.sourceId).join()==='source-revoke','new source is searchable');
   if(legacy){
    await reject(()=>reopened.recover(authority(4,[item])),'STALE_AUTHORITY_TOMBSTONE');
    await reject(()=>reopened.projections(),'SEARCH_NOT_READY');
    check(JSON.stringify(await reopened.tombstone(sourceId))===JSON.stringify(marker),'stale snapshot changed the local barrier');
   }
  }finally{reopened.close();}
 });
 for(const boundary of ['lock-wait','digest-wait'])await test('caller mutation during '+boundary+' cannot change the accepted snapshot',async(store,database)=>{
  const input=authority(100,[{sourceId:'source-synthetic',sourceEpoch:999,rowRevision:1}]),digest=SubtleCrypto.prototype.digest;
  let release,entered,operation,hashed,expectedDigest;
  const reached=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>release=resolve);
  let holder;
  try{
   SubtleCrypto.prototype.digest=async function(algorithm,data){let parsed;try{parsed=JSON.parse(decoder.decode(data));}catch{}
    if(parsed?.sequence===100&&parsed.ownerId===ownerId&&Array.isArray(parsed.tombstones)){hashed=structuredClone(parsed);if(boundary==='digest-wait'){entered();await barrier;}const result=await digest.call(this,algorithm,data);expectedDigest=[...new Uint8Array(result)].map(x=>x.toString(16).padStart(2,'0')).join('');return result;}return digest.call(this,algorithm,data);
   };
   if(boundary==='lock-wait'){holder=navigator.locks.request('memoed-store:'+database,async()=>{entered();await barrier;});await reached;operation=store.recover(input);}
   else {operation=store.recover(input);await Promise.race([reached,new Promise((_,reject)=>setTimeout(()=>reject(Error('AUTHORITY_DIGEST_BARRIER_NOT_REACHED')),5000))]);}
   input.sequence=777;input.ownerId='owner-other';input.confirmed=false;input.schemaVersion=2;input.policyVersion=2;input.tombstones[0].sourceId='source-delete';input.tombstones[0].sourceEpoch=1000;input.tombstones[0].rowRevision=8;input.tombstones.push({sourceId:'source-extra',sourceEpoch:1});
   release();await holder;
   let result,error;try{result=await operation;}catch(e){error=String(e);}
   const rows=await snapshot(database,ownerId),meta=rows.meta[0].value;
   const a=await store.tombstone('source-synthetic'),b=await store.tombstone('source-delete');
   const evidence={result,error,hashed,expectedDigest,sequence:meta.sequence,authorityDigest:meta.authorityDigest,purgedA:!!a,purgedB:!!b};
   try{check(!error,'captured valid authority rejected after caller mutation');check(result.sequence===100&&meta.sequence===100&&meta.authorityDigest===expectedDigest,'watermark or digest differs from captured authority');check(a?.sourceEpoch===999&&a?.rowRevision===1&&!b,'applied tombstones differ from hashed snapshot');check(decoder.decode(await store.original('source-delete'))===vectors.originalText,'caller mutation purged unrelated original');}catch(error){error.evidence=evidence;throw error;}
   return evidence;
  }finally{release?.();await holder;await operation?.catch(()=>{});SubtleCrypto.prototype.digest=digest;}
 });
 return {passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length,cases:results};
}
