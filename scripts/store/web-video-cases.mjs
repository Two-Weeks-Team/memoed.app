import {createMemoedCore} from '../../adapters/web/memoed.mjs';
import {createMemoedSource} from '../../adapters/web/runtime.mjs';
import {createProtectedOriginalResolver,createSourceStorePorts,openProtectedStore} from '../../adapters/web/store/protected-store.mjs';
import {createProtectedSourceSearch} from '../../adapters/web/store/projection-index.mjs';
import {originalBytesDuring} from './web-recovery-cases.mjs';

// Preserved synthetic VP9 WebM, with red, green and blue frames at 0/1/2 s.
const clip=Uint8Array.fromBase64([
 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAICEU2bdLpNu4tTq4QVSalmU6yBoU27i1Or',
 'hBZUrmtTrIHGTbuMU6uEElTDZ1OsggEiTbuMU6uEHFO7a1OsggHs7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrX',
 'sYMPQkBNgIRMYXZmV0GETGF2ZkSJiECncAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCG',
 'hVZfVlA5g4EBI+ODhDuaygDgkLCBELqBCJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn1HNz0WPAi2PFiAAAAAAAAAAB',
 'Z8icRaOHRU5DT0RFUkSHj0xhdmMgbGlidnB4LXZwOWfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDMuMDAwMDAwMDAwAB9DtnXs',
 '54EAo6qBAACAgkmDQgAA8AB2ADgkHBhKAAAgIAAo///+Z9P///2Rn////+vlHYCjmoED6ACGAECSnABQAAADYAAANF///+L4',
 'lAAAo5+BB9AAhgBAkpwATuAAA2AAAABuv/8dIz///L4g/QwAHFO7a5G7j7OBALeK94EB8YIBe/CBAw=='
].join(''));
const clipHash='8690ba98c51e0fe66b6d3e98d0f8009039f07cac30b29c54f6ca07cd9340081b';
const ownerId='owner-synthetic',clockDomain='video-fixture',clock=()=>3000;
const authority={schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:0,tombstones:[]};
const check=(pass,message)=>{if(!pass)throw Error(message);};
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
const request=q=>new Promise((resolve,reject)=>{
 q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);q.onblocked=()=>reject(Error('FIXTURE_CLEANUP_BLOCKED'));
});
const absent=(result,status)=>result.status===status&&!result.target&&!result.bytes;
async function rejects(run,code){
 try{await run();}catch(error){check(String(error).includes(code),'expected '+code+', got '+error);return;}
 throw Error('expected '+code);
}

async function mediaPixel({target,bytes}){
 const video=document.createElement('video'),url=URL.createObjectURL(new Blob([bytes],{type:target.mimeType}));
 const wait=event=>new Promise((resolve,reject)=>{
  const handlers=new AbortController();
  const finish=error=>{clearTimeout(timer);handlers.abort();if(error)reject(error);else resolve();};
  const timer=setTimeout(()=>finish(Error('fixture '+event+' timeout')),4000),options={once:true,signal:handlers.signal};
  video.addEventListener(event,()=>finish(),options);
  video.addEventListener('error',()=>finish(Error('fixture video decode failed')),options);
 });
 const frame=()=>new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>{video.cancelVideoFrameCallback(id);reject(Error('fixture presented frame timeout'));},4000);
  const id=video.requestVideoFrameCallback((_now,metadata)=>{clearTimeout(timer);resolve(metadata.mediaTime);});
 });
 try{
  const first=Promise.all([wait('loadeddata'),frame()]);video.src=url;
  let [,displayed]=await first;
  if(target.atMs){const seek=Promise.all([wait('seeked'),frame()]);video.currentTime=target.atMs/1000;[,displayed]=await seek;}
  check(displayed*1000===target.atMs,'fixture sampled a different presentation time');
  check(video.videoWidth===16&&video.videoHeight===8,'fixture raster changed');
  const reader=new OffscreenCanvas(16,8).getContext('2d');
  reader.drawImage(video,0,0);return [...reader.getImageData(0,0,1,1).data];
 }finally{video.removeAttribute('src');video.load();URL.revokeObjectURL(url);}
}

export async function videoOriginalCases(){
 const database='memoed-video-'+crypto.randomUUID(),checks=[];
 let store;
 try{
  const wasm=await import('/target/web-pkg/memoed_wasm.js');await wasm.default();
  const core=createMemoedCore(wasm),vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
  check(await sha(clip)===clipHash,'preserved video fixture changed');
  // Synthetic yellow 160×90 VP9 at 30000/1001 fps. ffprobe reports
  // adjacent PTS 968/1001 ms and 1969/2002 ms in this exact original.
  const fractional=new Uint8Array(await (await fetch('/scripts/store/fixtures/video-pts-rounding.webm')).arrayBuffer());
  const fractionalHash='d6179f0723b0e20f3c0590fcd6e6ab1d9f774d47c4f6315fa9b46e8c42ed2e05';
  check(await sha(fractional)===fractionalHash,'millisecond rounding fixture changed');
  store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const mutate=async(runId,mutation,original=async()=>clip)=>{
   const {id,sourceEpoch}=mutation.source;
   const ports=createSourceStorePorts({store,sourceId:id,generation:1,missingSourceEpoch:sourceEpoch,clock,original});
   const runtime=createMemoedSource({core,ports,journal:store.journal(runId,id,1),clock,clockDomain});
   await runtime.start({runId,clockDomain,startedAtMs:3000,stopAtMs:5000,mutation});return runtime.run();
  };
  const ingest=async(id,anchor,bytes=clip)=>{
   const hash=await sha(bytes);
   const source={...structuredClone(vectors.source),id,kind:'video',origin:'own_capture',
    original:{sha256:hash,bytes:bytes.length,availability:'local',handle:id},
    content:{...vectors.source.content,body:'합성 원본 영상',method:'ocr',originalSha256:hash,anchor}};
   const view=await mutate('ingest-'+id,{type:'ingest',source},async()=>bytes);
   check(view.saved&&view.indexed,'video was not saved and indexed: '+id);
  };
  const anchor=atMs=>({kind:'video_presentation',atMs});
  for(const time of [0,1000,1500,2000,3000,3001])await ingest('sample-'+time,anchor(time));
  for(const time of [1001,1002,2002])await ingest('fractional-'+time,anchor(time),fractional);
  await ingest('sample-revoke',anchor(2000));
  await ingest('sample-frame-fingerprint',{kind:'frame',atMs:2000,
   frameSha256:'469cf65d3ac998c4433b8b33bb36cbd1ea33e8637a891e1db0809485b9f16489'});
  await ingest('sample-asset-as-frame',{kind:'frame',atMs:2000,frameSha256:clipHash});
  const unsupported=clip.slice();unsupported.set(new TextEncoder().encode('test'),24);
  await ingest('sample-unsupported-container',anchor(1000),unsupported);
  await ingest('sample-truncated-webm',anchor(1000),clip.slice(0,36));
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const search=createProtectedSourceSearch({store,wasm}),open=createProtectedOriginalResolver({store,wasm});
  const find=(id,query='영상')=>search({ownerId,sourceIds:[id],query,limit:1,includeSamples:true});
  const pick=async(id,query)=>{const result=await find(id,query);check(result.result?.cards.length===1,'video search card missing: '+id);
   return [result.originalAccess,result.result.cards[0]];};
  const colors=[];
  for(const atMs of [0,1000,2000]){
   const hit=await pick('sample-'+atMs),opened=await open(...hit);
   check(opened.status==='local'&&opened.target.kind==='video'&&opened.target.atMs===atMs&&
    opened.target.durationMs===3000&&await sha(opened.bytes)===clipHash,'verified video frame did not open at '+atMs);
   colors.push(await mediaPixel(opened));
  }
  check(colors.every((rgba,channel)=>rgba[channel]>90&&rgba.every((value,index)=>
   index===channel||index===3||value<rgba[channel]/2)),
  'fixture seeks did not resolve distinguishable red/green/blue frames: '+JSON.stringify(colors));
  checks.push('reopen resolves 0/1/2-second WebM frames with RGB samples '+JSON.stringify(colors));
  const prototype=HTMLVideoElement.prototype,observe=prototype.requestVideoFrameCallback,rounding=[];
  let observed;
  prototype.requestVideoFrameCallback=function(callback){
   return observe.call(this,(now,metadata)=>{
    observed.push({seekSeconds:this.currentTime,presentedSeconds:metadata.mediaTime});
    callback(now,metadata);
   });
  };
  try{
   for(const atMs of [1001,2002,1002]){
    observed=[];
    const opened=await open(...await pick('fractional-'+atMs));
    rounding.push({atMs,status:opened.status,targetAtMs:opened.target?.atMs,
     sha256:opened.bytes&&await sha(opened.bytes),observed:observed.at(-1)});
   }
  }finally{prototype.requestVideoFrameCallback=observe;}
  check(rounding.slice(0,2).every(r=>r.status==='local'&&r.targetAtMs===r.atMs&&r.sha256===fractionalHash&&
   r.observed?.presentedSeconds===r.atMs/1000)&&rounding[2].status==='unverified_anchor'&&
   !rounding[2].targetAtMs&&!rounding[2].sha256&&rounding[2].observed?.presentedSeconds===1.001,
  'exact and inter-frame millisecond observations differ: '+JSON.stringify(rounding));
  checks.push('actual WebM millisecond boundary observations '+JSON.stringify(rounding));
  for(const id of ['sample-1500','sample-3000','sample-3001','sample-frame-fingerprint','sample-asset-as-frame','sample-unsupported-container','sample-truncated-webm']){
   check(absent(await open(...await pick(id)),'unverified_anchor'),'unsupported or unverified video anchor opened: '+id);
  }
  checks.push('non-frame seek, exclusive endpoint, unverified fingerprints and unsupported or truncated input yield no target');
  const hit=await pick('sample-2000'),peer=await openProtectedStore({database,ownerId:'fixture-other-owner'});
  try{
   const reads=await originalBytesDuring(async()=>{
    await rejects(()=>open(hit[0],{...hit[1],originalAnchor:anchor(1000)}),'original_mismatch');
    await rejects(()=>open(hit[0],{...hit[1],originalSha256:'a'.repeat(64)}),'original_mismatch');
    check(absent(await open(hit[0],{...hit[1],sourceId:'missing-video'}),'denied'),'other Source opened');
    check(absent(await open({...hit[0],generation:2},hit[1]),'stale'),'stale generation opened');
    check(absent(await createProtectedOriginalResolver({store:peer,wasm})(...hit),'denied'),'other owner opened');
   });
   check(reads===0,'invalid selection read video ciphertext');
  }finally{peer.close();}
  checks.push('changed PTS or asset hash, foreign Source/owner and stale generation are fenced before asset reads');
  const correction=await mutate('correct-video',{type:'correct_text',source:await store.source('sample-2000'),
   recordedAtMs:1794691000124,body:'정정한 합성 영상'});
  check(correction.indexed&&absent(await open(...hit),'stale'),'pre-correction video card opened');
  const current=await pick('sample-2000','정정한');
  for(const [id,snapshot,type] of [['sample-2000',current,'delete'],['sample-revoke',await pick('sample-revoke'),'revoke']]){
   check((await open(...snapshot)).target?.atMs===2000,'removal fixture had no verified frame');
   const after=await mutate(type+'-'+id,{type,source:await store.source(id),recordedAtMs:1794691000125});
   check(after.purged&&absent(await open(...snapshot),'denied')&&(await find(id)).result.cards.length===0&&
    !await store.stagedOriginal(id),'removed clip or card survived');
  }
  const seekHit=await pick('sample-1000');
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const reopen=createProtectedOriginalResolver({store,wasm});
  check(absent(await reopen(...current),'denied'),'reopen resurrected a removed video');
  checks.push('correction stales an old video card; deletion and revocation purge the asset and remain closed after reopening');
  const presented=Promise.withResolvers(),release=Promise.withResolvers();
  prototype.requestVideoFrameCallback=function(callback){
   return observe.call(this,(now,metadata)=>{
    if(metadata.mediaTime===1){presented.resolve();release.promise.then(()=>callback(now,metadata));}
    else callback(now,metadata);
   });
  };
  try{
   const pending=reopen(...seekHit).then(result=>({result}),error=>({error}));
   await Promise.race([presented.promise,pending.then(()=>{throw Error('open ended before the seek presented a frame');})]);
   store.close();release.resolve();
   const {result,error}=await pending;
   check(error?.message==='STORE_CLOSED',`closed Store video open returned ${result?.status??error} with ${result?.bytes?.length??0} bytes`);
   await rejects(()=>reopen(...seekHit),'STORE_CLOSED');
  }finally{release.resolve();prototype.requestVideoFrameCallback=observe;}
  checks.push('closing during a real WebM frame seek rejects the in-flight and subsequent opens');
  return {passed:checks.length,failed:0,checks};
 }catch(error){return {passed:checks.length,failed:1,checks,error:String(error?.stack??error)};}
 finally{store?.close();await request(indexedDB.deleteDatabase(database));}
}
