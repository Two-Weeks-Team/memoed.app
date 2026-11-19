import {createMemoedCore} from '../../adapters/web/memoed.mjs';
import {createMemoedCollection,createMemoedSource} from '../../adapters/web/runtime.mjs';
import {createProtectedCollectionStorePorts,createProtectedOriginalResolver,createSourceStorePorts,openProtectedStore} from '../../adapters/web/store/protected-store.mjs';
import {createProtectedSourceSearch} from '../../adapters/web/store/projection-index.mjs';
import {originalBytesDuring} from './web-recovery-cases.mjs';

const ownerId='owner-synthetic',domain='fixture-screen-clock',targetId='fixture-screen';
const authority={schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:0,tombstones:[]};
const check=(pass,message)=>{if(!pass)throw Error(message);};
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
const idb=q=>new Promise((resolve,reject)=>{
 q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
 if('onblocked' in q)q.onblocked=()=>reject(Error('FIXTURE_CLEANUP_BLOCKED'));
});

async function fixturePixels(){
 const screen=new OffscreenCanvas(64,48),canvas=screen.getContext('2d'),image=canvas.createImageData(64,48);
 for(let y=0;y<48;y++)for(let x=0;x<64;x++)image.data.set([(x*7)%256,(y*11)%256,(x+2*y)%256,255],(y*64+x)*4);
 canvas.putImageData(image,0,0);
 const cropAt=async x=>{
  const image=canvas.getImageData(x,33,16,8),clip=new OffscreenCanvas(16,8);
  clip.getContext('2d').putImageData(image,0,0);
  return {pixels:image.data,bytes:new Uint8Array(await (await clip.convertToBlob()).arrayBuffer())};
 };
 return [await cropAt(21),await cropAt(22)];
}

async function largeScreen(){
 const canvas=new OffscreenCanvas(2048,1024),raster=canvas.getContext('2d'),image=raster.createImageData(2048,1024);
 // Deterministic noisy RGB keeps the real PNG above Core's 4 MiB input bound.
 let state=31;
 for(let i=0;i<image.data.length;i+=4){
  state^=state<<13;state^=state>>>17;state^=state<<5;
  image.data.set([state&255,(state>>>8)&255,(state>>>16)&255,255],i);
 }
 raster.putImageData(image,0,0);
 return new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer());
}

export async function contextScreenCases(){
 const database='memoed-context-screen-'+crypto.randomUUID(),checks=[];
 let store;
 try{
  const wasm=await import('/target/web-pkg/memoed_wasm.js');await wasm.default();
  const core=createMemoedCore(wasm),vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
  const [crop,shifted]=await fixturePixels(),[hash,otherHash]=await Promise.all([sha(crop.bytes),sha(shifted.bytes)]);
  store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const runSource=async(runId,mutation)=>{
   const {id,sourceEpoch}=mutation.source,clock=()=>3000;
   const ports=createSourceStorePorts({store,sourceId:id,generation:1,missingSourceEpoch:sourceEpoch,clock,original:handle=>store.stagedOriginal(handle)});
   const runtime=createMemoedSource({core,ports,journal:store.journal(runId,id,1),clock,clockDomain:domain});
   await runtime.start({runId,clockDomain:domain,startedAtMs:3000,stopAtMs:5000,mutation});return runtime.run();
  };
  const ingest=async(id,original,atMs,frameSha256)=>{
   const source={...structuredClone(vectors.source),id,ownerId,kind:'capture',origin:'own_capture',original,
    content:{...vectors.source.content,method:'ocr',purpose:'own_record',body:'합성 화면 영역',originalSha256:original.sha256,
     anchor:{kind:'frame',atMs,frameSha256}}};
   const view=await runSource('ingest-'+id,{type:'ingest',source});
   check(view.saved&&view.indexed,'screen source was not saved and indexed: '+id);
  };
  const capture=async(id,atMs,frameSha256)=>{
   let now=1000;
   const clock=()=>now,handle=id+'-crop';
   const spec={runId:id,ownerId,clockDomain:domain,pressedAtMs:1000,stopAtMs:10000,scopeDigest:'fixture-region',
    permissionEpoch:8,targets:[targetId],audioAllowed:false,imagesAllowed:true,eventsAllowed:true};
   const timing=(lowerMs,upperMs)=>({rawClockDomain:domain,rawTicks:String(lowerMs),rawUnit:'ms',mappingId:'fixture-screen-map',
    mappedClockDomain:domain,verified:true,lowerMs,upperMs});
   const acquisition={authority:async()=>({ownerId,scopeDigest:spec.scopeDigest,permissionEpoch:8,targets:[targetId],audioAllowed:false,
    imagesAllowed:true,eventsAllowed:true,observedAtMs:now,revoked:false}),async execute(effect){
     if(effect.kind==='capture_frame')return {type:'frame_received',effectId:effect.id,asset:{assetId:'fixture-screen-crop',handle,sha256:hash,
      bytes:crop.bytes.length,mimeType:'image/png',timing:timing(2440,2442)}};
     return {type:'command_completed',effectId:effect.id,success:true,receiptId:'fixture-'+effect.kind};
    }};
   const ports=createProtectedCollectionStorePorts({store,wasm,contextId:id,generation:1,acquisition,original:async()=>crop.bytes});
   const collection=createMemoedCollection({core,ports,journal:store.collectionJournal(id,1),clock,clockDomain:domain});
   await collection.start(spec);
   now=2000;await collection.send({type:'tick'});await collection.run();
   now=2300;await collection.send({type:'set_region_mode',enabled:true});
   for(const [time,action,x,y] of [[2350,'down',21,33],[2400,'up',37,41]]){
    now=time;await collection.send({type:'input_observed',input:{eventId:action,gestureId:'screen-gesture',action,routing:'region_selection',
     targetId,x,y,coordinateSpace:'fixture-screen-px',timing:timing(time,time)}});
   }
   now=2450;await collection.run();
   now=3000;await collection.send({type:'release'});await collection.run();
   check(collection.view.saved,'protected screen ContextSet did not save');
   await ingest(id,await store.contextOriginal(id),atMs,frameSha256);
  };
  const ordinary='screen-ordinary-large',large=await largeScreen(),largeHash=await sha(large);
  check(large.length>4*1024*1024&&large.length<=64*1024*1024,'ordinary PNG did not exercise distinct Store and Core bounds');
  await store.putOriginal({sourceId:ordinary,handle:ordinary,bytes:large});
  await ingest(ordinary,{handle:ordinary,sha256:largeHash,bytes:large.length,availability:'local'},440,largeHash);
  await capture('screen-exact',440,hash);
  await capture('screen-revoked',440,hash);
  await capture('screen-model-time',441,hash);
  await capture('screen-shifted-hash',440,otherHash);
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const search=createProtectedSourceSearch({store,wasm}),open=createProtectedOriginalResolver({store,wasm});
  const find=id=>search({ownerId,sourceIds:[id],query:'화면',limit:1,includeSamples:true});
  const select=async id=>{const result=await find(id);check(result.result?.cards.length===1,'screen search card missing');
   return [result.originalAccess,result.result.cards[0]];};
  check(!await store.contextOriginal(ordinary)&&await sha(await store.original(ordinary))===largeHash,'ordinary PNG did not survive reopen as a standalone original');
  const ordinaryHit=await select(ordinary);
  const ordinaryReads=await originalBytesDuring(async()=>{
   const withheld=await open(...ordinaryHit);
   check(withheld.status==='unverified_anchor'&&!withheld.target&&!withheld.bytes,'ordinary screen exposed an unverified frame');
  });
  check(ordinaryReads===0,'opening an ordinary screen read original ciphertext');
  checks.push(`ordinary PNG (${large.length} bytes) without a claimed manifest still returns unverified_anchor without reading its original`);
  const hit=await select('screen-exact'),opened=await open(...hit),target=opened.target;
  check(opened.status==='local','protected screen region opened as '+opened.status);
  check(target.kind==='context_screen'&&target.assetId==='fixture-screen-crop'&&target.targetId===targetId&&target.clockDomain===domain&&
   target.acquiredStartMs===440&&target.acquiredEndMs===442,'screen occurrence or clock differs');
  const {selection,pixelRange}=target;
  check(selection.x===21&&selection.y===33&&selection.width===16&&selection.height===8&&selection.coordinateSpace==='fixture-screen-px'&&
   pixelRange.x===0&&pixelRange.y===0&&pixelRange.width===16&&pixelRange.height===8,'screen and raster ranges were conflated');
  const bitmap=await createImageBitmap(new Blob([opened.bytes],{type:'image/png'})),raster=new OffscreenCanvas(16,8).getContext('2d');
  try{raster.drawImage(bitmap,0,0);}finally{bitmap.close();}
  const rgba=raster.getImageData(0,0,16,8).data;
  check(await sha(opened.bytes)===hash&&rgba.length===512&&rgba.every((v,i)=>v===crop.pixels[i])&&
   shifted.pixels.some((v,i)=>v!==rgba[i]),'protected screenshot pixels were shifted');
  checks.push('reopen returns admitted region, verified interval and all 512 expected pixel channels');
  for(const id of ['screen-model-time','screen-shifted-hash']){
   const withheld=await open(...await select(id));
   check(withheld.status==='unverified_anchor'&&!withheld.target&&!withheld.bytes,'unauthenticated range or one-pixel shift opened');
  }
  checks.push('model time within uncertainty and the hash of a one-pixel-shifted crop are refused');
  check((await open({...hit[0],generation:2},hit[1])).status==='stale','obsolete generation opened screen pixels');
  const peer=await openProtectedStore({database,ownerId:'peer-owner'});
  try{check((await createProtectedOriginalResolver({store:peer,wasm})(...hit)).status==='denied','another owner opened pixels');}
  finally{peer.close();}
  for(const [id,type] of [['screen-exact','delete'],['screen-revoked','revoke']]){
   const old=await select(id),source=await store.source(id);
   check((await open(...old)).status==='local','removal fixture could not open beforehand');
   const view=await runSource(type+'-'+id,{type,source,recordedAtMs:1794691000124});
   check(view.purged&&(await open(...old)).status==='denied'&&(await find(id)).result.cards.length===0&&
     !await store.stagedOriginal(id+'-crop'),'removed screen pixels or card survived');
  }
  checks.push('owner and generation fence the original; delete and revoke purge the stored image');
  return {passed:checks.length,failed:0,checks};
 }catch(error){return {passed:checks.length,failed:1,checks,error:String(error?.stack??error)};}
 finally{store?.close();await idb(indexedDB.deleteDatabase(database));}
}
