import {createMemoedCore} from '../../adapters/web/memoed.mjs';
import {createMemoedSource} from '../../adapters/web/runtime.mjs';
import {createProtectedOriginalResolver,createSourceStorePorts,openProtectedStore} from '../../adapters/web/store/protected-store.mjs';
import {createProtectedSourceSearch} from '../../adapters/web/store/projection-index.mjs';
import {originalBytesDuring} from './web-recovery-cases.mjs';

// Synthetic 16×8 JPEG from the media fixture, with EXIF orientation 6.
const portrait=Uint8Array.fromBase64([
 '/9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAIBAQEBAQIBAQEC',
 'AgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYH',
 'CgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAIABADASIAAhEBAxEB/8QA',
 'HwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKB',
 'kaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWG',
 'h4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QA',
 'HwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEI',
 'FEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOE',
 'hYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oA',
 'DAMBAAIRAxEAPwD80f8Ahqr/AKkP/wAqn/2qj/hqr/qQ/wDyqf8A2qiiv9Uv+JJfoxf9CD/y6xv/AM0n6B/xN99In/od/wDl',
 'thP/AJnP/9k='
].join(''));
const portraitHash='6030dcf7568e309bd925cfd3033c311c444182b549c32e4c69a1678f99d6bec9';
const ownerId='owner-synthetic',clockDomain='photo-fixture',clock=()=>3000;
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

export async function photoOriginalCases(){
 const database='memoed-photo-'+crypto.randomUUID(),checks=[];
 let store;
 try{
  const wasm=await import('/target/web-pkg/memoed_wasm.js');await wasm.default();
  const core=createMemoedCore(wasm),vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
  check(await sha(portrait)===portraitHash,'preserved JPEG fixture changed');
  store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const mutate=async(runId,mutation,original=async()=>portrait)=>{
   const {id,sourceEpoch}=mutation.source;
   const ports=createSourceStorePorts({store,sourceId:id,generation:1,missingSourceEpoch:sourceEpoch,clock,original});
   const runtime=createMemoedSource({core,ports,journal:store.journal(runId,id,1),clock,clockDomain});
   await runtime.start({runId,clockDomain,startedAtMs:3000,stopAtMs:5000,mutation});return runtime.run();
  };
  const ingest=async(id,anchor,bytes=portrait)=>{
   const hash=await sha(bytes);
   const source={...structuredClone(vectors.source),id,kind:'photo',origin:'own_capture',
    original:{sha256:hash,bytes:bytes.length,availability:'local',handle:id},
    content:{...vectors.source.content,body:'합성 방향 사진',method:'ocr',originalSha256:hash,anchor}};
   const view=await mutate('ingest-'+id,{type:'ingest',source},async()=>bytes);
   check(view.saved&&view.indexed,'photo was not saved and indexed: '+id);
  };
  const whole='fixture-photo-whole',area='fixture-photo-area',revoke='fixture-photo-revoke';
  const rect={x:3,y:6,width:2,height:4},anchor={kind:'photo_region',rect};
  await ingest(whole,{kind:'frame',atMs:0,frameSha256:portraitHash});
  await ingest(area,anchor);
  await ingest(revoke,anchor);
  await ingest('photo-outside-displayed',{kind:'photo_region',rect:{x:7,y:1,width:2,height:2}});
  await ingest('photo-wrong-frame',{kind:'frame',atMs:0,frameSha256:'a'.repeat(64)});
  await ingest('photo-model-time',{kind:'frame',atMs:1,frameSha256:portraitHash});
  await ingest('photo-corrupt-jpeg',anchor,Uint8Array.of(0xff,0xd8,0xff,0xd9));
  const pngCanvas=new OffscreenCanvas(8,16);
  pngCanvas.getContext('2d').fillRect(0,0,8,16);
  const png=new Uint8Array(await (await pngCanvas.convertToBlob()).arrayBuffer());
  await ingest('photo-unsupported-png',anchor,png);
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const search=createProtectedSourceSearch({store,wasm}),open=createProtectedOriginalResolver({store,wasm});
  const find=(id,query='사진')=>search({ownerId,sourceIds:[id],query,limit:1,includeSamples:true});
  const pick=async(id,query)=>{const result=await find(id,query);check(result.result?.cards.length===1,'photo search card missing: '+id);
   return [result.originalAccess,result.result.cards[0]];};
  check(await sha(await store.original(whole))===portraitHash,'reopen lost the original JPEG');
  const wholeHit=await pick(whole),full=await open(...wholeHit);
  check(full.status==='local','protected standalone photo opened as '+full.status);
  check(full.target.kind==='photo'&&full.target.pixelRange.width===8&&full.target.pixelRange.height===16&&
   await sha(full.bytes)===portraitHash,'whole photo did not preserve its displayed bounds and raw hash');
  checks.push('reopen returns the authenticated 8×16 displayed photo, with its original JPEG bytes');
  const hit=await pick(area),selected=await open(...hit),target=selected.target;
  check(selected.status==='local'&&target.coordinateSpace==='oriented_image_pixels'&&target.orientation==='from-image'&&
   target.rasterWidth===8&&target.rasterHeight===16&&await sha(selected.bytes)===portraitHash&&
   Object.keys(rect).every(key=>target.pixelRange[key]===rect[key]),'stored region did not open in oriented image pixels');
  const bitmap=await createImageBitmap(new Blob([selected.bytes],{type:target.mimeType}),{imageOrientation:target.orientation});
  const {x,y,width,height}=target.pixelRange,reader=new OffscreenCanvas(8,16).getContext('2d');
  try{reader.drawImage(bitmap,0,0);}finally{bitmap.close();}
  const crop=reader.getImageData(x,y,width,height).data,shift=reader.getImageData(x+1,y,width,height).data;
  const blue=(p,i)=>p[i+2]>150&&p[i]<100,red=(p,i)=>p[i]>170&&p[i+2]<100;
  // EXIF 6 moves the encoded top red rows to the right. The approved
  // two-column region straddles that edge. A one-pixel shift is all red.
  for(let row=0;row<height;row++){
   const i=row*width*4;
   check(blue(crop,i)&&red(crop,i+4)&&red(shift,i)&&red(shift,i+4),'photo orientation or crop shifted at row '+row);
  }
  checks.push('the admitted crop crosses the expected rotated blue/red edge; a one-pixel shift is visibly different');
  for(const id of ['photo-outside-displayed','photo-wrong-frame','photo-model-time','photo-corrupt-jpeg','photo-unsupported-png']){
   check(absent(await open(...await pick(id)),'unverified_anchor'),'unsupported or mismatched anchor opened: '+id);
  }
  checks.push('raw-space bounds, a mismatched frame or time, undecodable JPEG and unsupported PNG yield no verified target');
  const peer=await openProtectedStore({database,ownerId:'fixture-other-owner'});
  try{
   const reads=await originalBytesDuring(async()=>{
    const shifted=structuredClone(hit[1]);shifted.originalAnchor.rect.x++;
    await rejects(()=>open(hit[0],shifted),'original_mismatch');
    await rejects(()=>open(hit[0],{...hit[1],originalSha256:'a'.repeat(64)}),'original_mismatch');
    check(absent(await open(hit[0],{...hit[1],sourceId:'photo-unknown'}),'denied'),'wrong source opened');
    check(absent(await open({...hit[0],generation:2},hit[1]),'stale'),'stale generation opened');
    check(absent(await createProtectedOriginalResolver({store:peer,wasm})(...hit),'denied'),'different owner opened');
   });
   check(reads===0,'an untrusted card caused an original ciphertext read');
  }finally{peer.close();}
  checks.push('shifted card coordinates, alternate hash, wrong owner/source and stale generation are fenced before original reads');
  const correction=await mutate('correct-'+area,{type:'correct_text',source:await store.source(area),
   recordedAtMs:1794691000124,body:'정정한 합성 사진'});
  check(correction.indexed&&absent(await open(...hit),'stale'),'pre-correction photo card opened');
  const current=await pick(area,'정정한');
  check(current[1].matchOrigin==='user_correction'&&(await open(...current)).target.pixelRange.x===rect.x,'correction changed the original anchor');
  for(const [id,snapshot,type] of [[area,current,'delete'],[revoke,await pick(revoke),'revoke']]){
   check((await open(...snapshot)).status==='local','removal fixture had no verified original');
   const after=await mutate(type+'-'+id,{type,source:await store.source(id),recordedAtMs:1794691000125});
   check(after.purged&&absent(await open(...snapshot),'denied')&&(await find(id)).result.cards.length===0&&
    !await store.stagedOriginal(id),'removed photo bytes or card survived');
  }
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const reopen=createProtectedOriginalResolver({store,wasm});
  check(absent(await reopen(...current),'denied'),'reopen resurrected deleted pixels');
  checks.push('correction invalidates an old card; deletion and revocation fence current cards and purge original bytes');
  const decode=globalThis.createImageBitmap;
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  let decoded=false;
  globalThis.createImageBitmap=async(...args)=>{
   started.resolve();await release.promise;
   const bitmap=await decode(...args);decoded=true;return bitmap;
  };
  try{
   const pending=reopen(...wholeHit).then(result=>({result}),error=>({error}));
   await Promise.race([started.promise,pending.then(()=>{throw Error('photo open ended before the decoder gate');})]);
   store.close();release.resolve();
   const {result,error}=await pending;
   check(decoded,'close regression did not exercise the real browser decoder');
   check(error?.message==='STORE_CLOSED',`closed Store photo open returned ${result?.status??error} with ${result?.bytes?.length??0} bytes`);
   await rejects(()=>reopen(...wholeHit),'STORE_CLOSED');
  }finally{release.resolve();globalThis.createImageBitmap=decode;}
  checks.push('closing during actual JPEG decoding rejects the in-flight and subsequent opens');
  return {passed:checks.length,failed:0,checks};
 }catch(error){return {passed:checks.length,failed:1,checks,error:String(error?.stack??error)};}
 finally{store?.close();await request(indexedDB.deleteDatabase(database));}
}
