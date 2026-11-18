import {createMemoedCore} from '../../adapters/web/memoed.mjs';
import {createMemoedCollection,createMemoedSource} from '../../adapters/web/runtime.mjs';
import * as protectedStore from '../../adapters/web/store/protected-store.mjs';
import {createProtectedSourceSearch} from '../../adapters/web/store/projection-index.mjs';

const check=(condition,message)=>{if(!condition)throw Error(message);};
const ownerId='owner-synthetic',clockDomain='fixture-monotonic';
const authority={schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:0,tombstones:[]};
const encode=new TextEncoder();
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
const idb=q=>new Promise((resolve,reject)=>{
 q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
 if('onblocked' in q)q.onblocked=()=>reject(Error('FIXTURE_CLEANUP_BLOCKED'));
});

async function rejects(action,code){
 try{await action();}catch(error){check(error.message===code,'expected '+code+', received '+error);return;}
 throw Error('expected '+code);
}

async function record(database,kind,id,value){
 const db=await idb(indexedDB.open(database));
 try{
  const key=[ownerId,kind,id];
  if(value===undefined)return await idb(db.transaction('records').objectStore('records').get(key));
  await new Promise((resolve,reject)=>{
   const tx=db.transaction('records','readwrite'),rows=tx.objectStore('records');
   tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
   if(value===null)rows.delete(key);else rows.put(value,key);
  });
 }finally{db.close();}
}

function wav(period){
 const bytes=new Uint8Array(8044),view=new DataView(bytes.buffer);
 for(const [offset,tag] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']])bytes.set(encode.encode(tag),offset);
 for(const [offset,value] of [[4,8036],[16,16],[24,16000],[28,32000],[40,8000]])view.setUint32(offset,value,true);
 for(const [offset,value] of [[20,1],[22,1],[32,2],[34,16]])view.setUint16(offset,value,true);
 for(let i=0;i<4000;i++)view.setInt16(44+i*2,i%period<period/2?10000:-10000,true);
 return bytes;
}

async function png(large){
 const canvas=new OffscreenCanvas(2,2);
 canvas.getContext('2d').fillRect(0,0,2,2);
 const original=new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
 if(!large)return original;
 const start=original.length-12,extra=64*1024*1024;
 const bytes=new Uint8Array(original.length+extra+12),view=new DataView(bytes.buffer);
 bytes.set(original.subarray(0,start));
 view.setUint32(start,extra);bytes.set(encode.encode('tEXtsynthetic\0'),start+4);
 const end=start+8+extra;
 bytes.fill(120,start+18,end);
 const crcTable=Uint32Array.from({length:256},(_,b)=>{
  for(let i=0;i<8;i++)b=(b>>>1)^((b&1)?0xedb88320:0);
  return b;
 });
 let crc=0xffffffff;
 for(let i=start+4;i<end;i++)crc=(crc>>>8)^crcTable[(crc^bytes[i])&255];
 view.setUint32(end,(crc^0xffffffff)>>>0);bytes.set(original.subarray(start),end+4);
 return bytes;
}

async function recoverFinalStore(database,store,wasm,core,beforeOutcome){
 const contextId=beforeOutcome?'mixed-before-outcome':'image-after-outcome',targetId='fixture-screen';
 const handle=contextId+'-image',audioHandle=contextId+'-audio';
 const bytes=await png(beforeOutcome),hash=await sha(bytes),audio=wav(32),audioHash=await sha(audio);
 let now=1000,attempts=0,effectId,started;
 const clock=()=>now;
 const spec={runId:contextId,ownerId,clockDomain,pressedAtMs:1000,stopAtMs:10000,scopeDigest:'fixture-image',
  permissionEpoch:8,targets:[targetId],audioAllowed:beforeOutcome,imagesAllowed:true,eventsAllowed:false};
 const acquisition={async execute(effect){
  if(effect.kind==='capture_frame')return {type:'frame_received',effectId:effect.id,asset:{assetId:'large-image',handle,
   sha256:hash,bytes:bytes.length,mimeType:'image/png',timing:{rawClockDomain:clockDomain,rawTicks:'2210',rawUnit:'ms',
    mappingId:'fixture-image-map',mappedClockDomain:clockDomain,verified:true,lowerMs:2210,upperMs:2210}}};
  if(effect.kind==='start_acquisition')started=effect.id;
  return {type:'command_completed',effectId:effect.id,success:true,receiptId:'fixture-'+effect.kind};
 }};
 const captureAuthority=async()=>{
  const {scopeDigest,permissionEpoch,targets,audioAllowed,imagesAllowed,eventsAllowed}=spec;
  return {ownerId,scopeDigest,permissionEpoch,targets,audioAllowed,imagesAllowed,eventsAllowed,observedAtMs:now,revoked:false};
 };
 const ports=protectedStore.createProtectedCollectionStorePorts({store,wasm,contextId,generation:1,
  acquisition:{...acquisition,authority:captureAuthority},original:async id=>id===audioHandle?audio:bytes});
 const journal=store.collectionJournal(contextId,1),commit=journal.commit.bind(journal);
 const recordOutcome=journal.recordOutcome.bind(journal);
 journal.recordOutcome=(effect,event)=>{
  if(beforeOutcome&&effect.kind==='store_context'&&event.success)throw Error('SIMULATED_BEFORE_JOURNAL_OUTCOME');
  return recordOutcome(effect,event);
 };
 journal.commit=(expected,value)=>{
  if(!beforeOutcome&&value.view.saved)throw Error('SIMULATED_AFTER_DURABLE_OUTCOME');
  return commit(expected,value);
 };
 const runtime=createMemoedCollection({core,journal,clock,clockDomain,ports:{...ports,execute(effect,context){
  if(effect.kind==='store_context'){
   effectId=effect.id;
   if(++attempts<3)throw Error('SIMULATED_STORE_FAILURE');
  }
  return ports.execute(effect,context);
 }}});
 await runtime.start(spec);
 now=2000;await runtime.send({type:'tick'});await runtime.run();
 now=2200;await runtime.send({type:'request_frame',targetId});
 now=2220;await runtime.run();
 if(beforeOutcome){
  await rejects(()=>store.putOriginal({sourceId:'ordinary-size-cap',handle:'ordinary-size-cap',bytes}),'PAYLOAD_TOO_LARGE');
  now=2400;await runtime.send({type:'audio_received',startEffectId:started,asset:{assetId:'mixed-audio',handle:audioHandle,
   sha256:audioHash,bytes:audio.length,mimeType:'audio/wav',timing:{rawClockDomain:clockDomain,rawTicks:'2100',rawUnit:'ms',
    mappingId:'fixture-audio-map',mappedClockDomain:clockDomain,verified:true,lowerMs:2100,upperMs:2350}}});
 }
 now=2500;await runtime.send({type:'release'});await runtime.run();
 await runtime.send({type:'retry_save'});await runtime.run();
 check(attempts===2&&!await store.contextOriginal(contextId),'failed Store attempt published provenance');
 await runtime.send({type:'retry_save'});
 await rejects(()=>runtime.run(),beforeOutcome?'SIMULATED_BEFORE_JOURNAL_OUTCOME':'SIMULATED_AFTER_DURABLE_OUTCOME');
 const outcome=await journal.loadOutcome(effectId,'store_context');
 check(attempts===3&&!!await store.contextOriginal(contextId),'last Store original was not durable');
 const reopened=await protectedStore.openProtectedStore({database,ownerId});
 try{
  now=5;
  let reexecutions=0;
  const restored=createMemoedCollection({core,journal:reopened.collectionJournal(contextId,1),clock,clockDomain:'new-fixture-clock',
   ports:{authority:captureAuthority,execute(){reexecutions++;throw Error('RESTORE_REEXECUTED_CAPTURE');}}});
  await restored.restore(contextId);await restored.run();
  const recovered=await reopened.stagedOriginal(handle);
  check(recovered.length===bytes.length&&await sha(recovered)===hash,'admitted image was not preserved');
  if(beforeOutcome){
   const recoveredAudio=await reopened.stagedOriginal(audioHandle);
   check(await sha(recoveredAudio)===audioHash,'mixed WAV did not survive StoreContext');
   const decoded=await new OfflineAudioContext(1,4000,16000).decodeAudioData(recoveredAudio.buffer);
   check(decoded.length===4000&&decoded.duration===.25,'mixed WAV extent changed');
  }
  check(restored.view.saved&&outcome?.success&&restored.state.storeReceipt===outcome.receiptId&&reexecutions===0,
   'restore lost a durable Store success '+JSON.stringify({beforeOutcome,phase:restored.view.phase,hasOutcome:!!outcome,
    retrySave:restored.view.canRetrySave,reexecutions,imageBytes:recovered.length,mixedWavVerified:beforeOutcome}));
 }finally{reopened.close();}
}

export async function contextAudioCases(){
 const database='memoed-context-audio-'+crypto.randomUUID();
 const checks=[];
 let store;
 try{
  const wasm=await import('/target/web-pkg/memoed_wasm.js');await wasm.default();
  const core=createMemoedCore(wasm),vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
  const {openProtectedStore,createProtectedOriginalResolver,createProtectedCollectionStorePorts,createSourceStorePorts}=protectedStore;
  store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const mutateSource=async(runId,mutation,original)=>{
   const {id,sourceEpoch}=mutation.source,clock=()=>3000;
   const ports=createSourceStorePorts({store,sourceId:id,generation:1,missingSourceEpoch:sourceEpoch,clock,original});
   const runtime=createMemoedSource({core,ports,journal:store.journal(runId,id,1),clock,clockDomain});
   await runtime.start({runId,clockDomain,startedAtMs:3000,stopAtMs:5000,mutation});
   return runtime.run();
  };
  const ingest=async(id,original,startMs,endMs,load)=>{
   const source={...structuredClone(vectors.source),id,ownerId,kind:'capture',origin:'own_capture',original,
    content:{...vectors.source.content,purpose:'own_record',method:'asr',body:'합성 획득 음성',originalSha256:original.sha256,
     anchor:{kind:'audio',startMs,endMs}}};
   const view=await mutateSource('ingest-'+id,{type:'ingest',source},load);
   check(view.saved&&view.indexed,'actual protected Source save failed '+id);
  };
  const capture=async(contextId,startMs,endMs,shortClock=false)=>{
   const assets=new Map([['chunk-first',wav(32)],['chunk-last',wav(64)]]);
   let now=1000,started,saved,loads=0;
   const clock=()=>now;
   const spec={runId:contextId,ownerId,clockDomain,pressedAtMs:1000,stopAtMs:10000,scopeDigest:'fixture-audio',
    permissionEpoch:7,targets:[],audioAllowed:true,imagesAllowed:false,eventsAllowed:false};
   const acquisition={authority:async()=>({ownerId,scopeDigest:spec.scopeDigest,permissionEpoch:7,targets:[],audioAllowed:true,
    imagesAllowed:false,eventsAllowed:false,observedAtMs:now,revoked:false}),
   async execute(effect){
    check(['start_acquisition','stop_acquisition'].includes(effect.kind),'unexpected acquisition command');
    if(effect.kind==='start_acquisition')started=effect.id;
    return {type:'command_completed',effectId:effect.id,success:true,receiptId:'fixture-'+effect.kind};
   }};
   const collectionPorts=createProtectedCollectionStorePorts({store,wasm,contextId,generation:1,acquisition,
    original:async handle=>{loads++;return assets.get(handle.slice(contextId.length+1));}});
   const collection=createMemoedCollection({core,journal:store.collectionJournal(contextId,1),clock,clockDomain,ports:{...collectionPorts,
    execute(effect,context){if(effect.kind==='store_context')saved=effect;return collectionPorts.execute(effect,context);}}});
   await collection.start(spec);
   now=2000;await collection.send({type:'tick'});await collection.run();
   for(const [assetId,lowerMs,upperMs] of [['chunk-first',2075,shortClock?2324:2325],['chunk-last',2575,2825]]){
    const bytes=assets.get(assetId),handle=contextId+'-'+assetId;now=upperMs+1;
    const timing={rawClockDomain:'fixture-pcm',rawTicks:String(lowerMs*1e6),rawUnit:'ns',mappingId:'fixture-mapping',
     mappedClockDomain:clockDomain,verified:true,lowerMs,upperMs};
    await collection.send({type:'audio_received',startEffectId:started,asset:{assetId,handle,sha256:await sha(bytes),
     bytes:bytes.length,mimeType:'audio/wav',timing}});
   }
   now=3000;await collection.send({type:'release'});await collection.run();
   check(saved&&collection.view.saved&&loads===2,'actual collection runtime did not save ContextSet');
   await rejects(()=>collectionPorts.execute(saved,{}),'UNCLAIMED_CONTEXT');
   check(loads===2,'unclaimed StoreContext loaded a member');
   const original=await store.contextOriginal(contextId);
   check(original?.sha256===saved.manifestSha256,'protected provenance missing');
   await ingest(contextId,original,startMs,endMs,handle=>store.stagedOriginal(handle));
   return saved.manifest;
  };
  const first='context-first',last='context-last',gap='context-gap',outside='context-outside',short='context-short';
  const firstManifest=await capture(first,75,325);
  await capture(last,575,825);
  await capture(gap,325,575);
  await capture(outside,74,325);
  await capture(short,75,324,true);
  const unproven='context-unproven',raw=encode.encode(JSON.stringify({...firstManifest,contextId:unproven}));
  await ingest(unproven,{sha256:await sha(raw),bytes:raw.length,availability:'local',handle:'original-'+unproven},75,325,async()=>raw);
  checks.push('claimed StoreContext stores exact manifest plus two protected WAV files');

  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const find=createProtectedSourceSearch({store,wasm});
  const resolve=createProtectedOriginalResolver({store,wasm});
  const search=id=>find({ownerId,sourceIds:[id],query:'획득',limit:1,includeSamples:true});
  const select=async id=>{
   const response=await search(id),card=response.result?.cards[0];
   check(card,'actual stored ContextSet did not search '+id);return [response.originalAccess,card];
  };
  const handles=new Map();
  for(const [id,assetId,startMs,endMs,period] of [[first,'chunk-first',75,325,32],[last,'chunk-last',575,825,64]]){
   const selected=await select(id);handles.set(id,selected);
   const opened=await resolve(...selected);
   check(opened.status==='local'&&opened.target.kind==='context_audio'&&opened.target.assetId===assetId&&
    opened.target.clockDomain===clockDomain&&opened.target.startMs===startMs&&opened.target.endMs===endMs,'wrong selected local chunk '+id);
   check(opened.bytes instanceof Uint8Array&&await sha(opened.bytes)===await sha(wav(period)),'wrong encrypted child bytes '+id);
   const decoded=await new OfflineAudioContext(1,4000,16000).decodeAudioData(opened.bytes.buffer);
   check(decoded.length===4000&&decoded.duration===.25,'wrong acquired WAV duration '+id);
  }
  checks.push('reopen finds both exact admitted ranges and decodes the matching 250 ms WAV');
  for(const id of [gap,outside,unproven]){
   const blocked=await resolve(...await select(id));
   check(blocked.status==='unverified_anchor'&&!blocked.target&&!blocked.bytes,'unverified media opened '+id);
  }
  const shortSelection=await select(short);
  await rejects(()=>resolve(...shortSelection),'CONTEXT_WAV_RANGE_MISMATCH');
  checks.push('missing, overlapping, unwitnessed, and WAV-duration-mismatched ranges do not open');

  const [access,card]=handles.get(first),handle=firstManifest.audio[0].handle;
  check((await resolve({...access,generation:2},card)).status==='stale','obsolete generation opened a media target');
  await rejects(()=>resolve(access,{...card,matchOrigin:'original_text'}),'original_mismatch');
  const peer=await openProtectedStore({database,ownerId:'peer-owner'});
  try{
   const peerResolve=createProtectedOriginalResolver({store:peer,wasm});
   check((await peerResolve(access,card)).status==='denied','other owner opened a media target');
   await peer.putOriginal({sourceId:first,handle,bytes:wav(32)});
  }finally{peer.close();}
  const savedRow=await record(database,'original',handle);
  await record(database,'original',handle,null);
  try{
   await store.putOriginal({sourceId:'foreign-asset-source',handle,bytes:wav(32)});
   await rejects(()=>resolve(access,card),'CONTEXT_MEMBER_MISMATCH');
  }finally{await record(database,'original',handle,savedRow);}
  checks.push('other owner and same-hash original authenticated to another Source are refused');

  for(const [id,type] of [[first,'delete'],[last,'revoke']]){
   const source=await store.source(id);
   const view=await mutateSource(type+'-'+id,{type,source,recordedAtMs:1794691000124},async()=>{throw Error('removal staged an original');});
   check(view.purged&&(await resolve(...handles.get(id))).status==='denied','removed ContextSet opened '+id);
   const memberHandle=id+'-chunk-first';
   check((await search(id)).result.cards.length===0&&!await store.contextOriginal(id)&&
    !await record(database,'original',memberHandle)&&!await record(database,'journal',id),'purged Context material persisted '+id);
  }
  checks.push('durable delete and revoke remove the ContextSet marker, bytes and Collection journal');
  await recoverFinalStore(database,store,wasm,core,false);
  checks.push('final Store outcome survives reopening before state publication');
  await recoverFinalStore(database,store,wasm,core,true);
  checks.push('mixed large PNG and WAV survive reopening before ordinary outcome publication');
  return {passed:checks.length,failed:0,checks};
 }catch(error){return {passed:checks.length,failed:1,checks,error:String(error?.stack??error)};}
 finally{
  store?.close();await idb(indexedDB.deleteDatabase(database));
 }
}
