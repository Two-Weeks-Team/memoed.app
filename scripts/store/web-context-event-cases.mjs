import {createMemoedCore} from '../../adapters/web/memoed.mjs';
import {createMemoedCollection,createMemoedSource} from '../../adapters/web/runtime.mjs';
import {createProtectedCollectionStorePorts,createProtectedOriginalResolver,createSourceStorePorts,openProtectedStore} from '../../adapters/web/store/protected-store.mjs';
import {createProtectedSourceSearch} from '../../adapters/web/store/projection-index.mjs';
import {originalBytesDuring} from './web-recovery-cases.mjs';

const ownerId='owner-synthetic',domain='fixture-context-clock',rawDomain='fixture-input-clock';
const targetId='fixture-window',coordinateSpace='fixture-window-px';
const authority={schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:0,tombstones:[]};
const check=(pass,message)=>{if(!pass)throw Error(message);};
const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),n=>n.toString(16).padStart(2,'0')).join('');
const idb=q=>new Promise((resolve,reject)=>{
 q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);q.onblocked=()=>reject(Error('FIXTURE_CLEANUP_BLOCKED'));
});
const absent=(resolution,status)=>resolution.status===status&&!resolution.target&&!resolution.bytes;

export async function contextEventCases(){
 const database='memoed-event-'+crypto.randomUUID(),importedDb=database+'-imported',checks=[];
 let store,imported;
 try{
  const wasm=await import('/target/web-pkg/memoed_wasm.js');await wasm.default();
  const core=createMemoedCore(wasm),vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
  store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const capture=async(id)=>{
   let now=1000;
   const clock=()=>now,spec={runId:id,ownerId,clockDomain:domain,pressedAtMs:1000,stopAtMs:10000,scopeDigest:'fixture-input-only',
    permissionEpoch:9,targets:[targetId],audioAllowed:false,imagesAllowed:false,eventsAllowed:true};
   const acquisition={authority:async()=>({ownerId,scopeDigest:spec.scopeDigest,permissionEpoch:9,targets:[targetId],
    audioAllowed:false,imagesAllowed:false,eventsAllowed:true,observedAtMs:now,revoked:false}),
    execute:async effect=>({type:'command_completed',effectId:effect.id,success:true,receiptId:'synthetic-'+effect.kind})};
   const ports=createProtectedCollectionStorePorts({store,wasm,contextId:id,generation:1,acquisition,
    original:async()=>{throw Error('event-only Collection requested a media original');}});
   const runtime=createMemoedCollection({core,ports,journal:store.collectionJournal(id,1),clock,clockDomain:domain});
   await runtime.start(spec);
   now=2000;await runtime.send({type:'tick'});await runtime.run();
   for(const [action,observed,lowerMs,upperMs,x,y,rawTicks] of [
    ['down',2150,2144,2149,-12,34,'9890000123'],['move',2180,2170,2179,-11,35,'9920000123'],['up',2200,2196,2199,-10,35,'9940000123']
   ]){
    now=observed;
    await runtime.send({type:'input_observed',input:{eventId:'fixture-'+action,gestureId:'fixture-gesture',action,
     routing:'pass_through',targetId,x,y,coordinateSpace,timing:{rawClockDomain:rawDomain,rawTicks,rawUnit:'ns',
      mappingId:'fixture-input-map',mappedClockDomain:domain,verified:true,lowerMs,upperMs}}});
   }
   now=3000;await runtime.send({type:'release'});await runtime.run();
   check(runtime.view.saved,'event-only ContextSet did not save');
   const original=await store.contextOriginal(id),raw=await store.stagedOriginal(original.handle);
   const manifest=JSON.parse(new TextDecoder().decode(raw));
   check(await sha(raw)===original.sha256&&manifest.events.length===2&&manifest.images.length===0&&manifest.audio.length===0&&
    manifest.admissions['event:fixture-down']>0&&manifest.admissions['event:fixture-move']==null,'event-only Store manifest changed');
   return {original,raw,manifest};
  };
  const mutate=async(connection,runId,mutation,bytes)=>{
   const {id,sourceEpoch}=mutation.source,clock=()=>3100;
   const ports=createSourceStorePorts({store:connection,sourceId:id,generation:1,missingSourceEpoch:sourceEpoch,clock,original:async()=>bytes});
   const runtime=createMemoedSource({core,ports,journal:connection.journal(runId,id,1),clock,clockDomain:domain});
   await runtime.start({runId,clockDomain:domain,startedAtMs:3100,stopAtMs:5000,mutation});return runtime.run();
  };
  const ingest=async(connection,id,root,anchor,method='observed_input',body='입력 이벤트')=>{
   const source={...structuredClone(vectors.source),id,ownerId,kind:'capture',origin:'own_capture',original:root.original,
    content:{...vectors.source.content,body,method,originalSha256:root.original.sha256,anchor}};
   const view=await mutate(connection,'ingest-'+id,{type:'ingest',source},root.raw);
   check(view.saved&&view.indexed,'input event was not saved and indexed: '+id);
  };
  const search=(connection,id,query='이벤트')=>createProtectedSourceSearch({store:connection,wasm})({ownerId,sourceIds:[id],query,limit:1,includeSamples:true});
  const pick=async(connection,id,query)=>{const result=await search(connection,id,query);check(result.result?.cards.length===1,'input event search card missing: '+id);
   return [result.originalAccess,result.result.cards[0]];};
  const open=(connection)=>createProtectedOriginalResolver({store:connection,wasm});
  const legacy='fixture-event-legacy',old=await capture(legacy);
  await ingest(store,legacy,old,{kind:'frame',atMs:144,frameSha256:old.original.sha256},'ocr');
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  check((await open(store)(...await pick(store,legacy))).status==='unverified_anchor','event-only manifest unexpectedly opened as a frame');
  checks.push('the actual event-only manifest reopens and searches, with no resolved frame on the legacy anchor');
  const id='fixture-event-exact',root=await capture(id);
  const anchor={kind:'context_event',selection:{eventId:'fixture-down',targetId,coordinateSpace,rawClockDomain:rawDomain,
   clockDomain:domain,startMs:144,endMs:149}};
  await ingest(store,id,root,anchor);
  const unsupported='fixture-event-unsupported-claim',unsupportedRoot=await capture(unsupported);
  let rejected;
  try{await ingest(store,unsupported,unsupportedRoot,anchor,'observed_input','예약 완료 및 녹화 저장');}
  catch(error){rejected=error;}
  const revoke='fixture-event-revoke',revokeRoot=await capture(revoke);
  await ingest(store,revoke,revokeRoot,anchor);
  const mismatches={
   'missing':{eventId:'fixture-move',startMs:170,endMs:179},'different-event':{eventId:'fixture-up'},
   'raw-clock':{rawClockDomain:'other-input-clock'},'mapped-clock':{clockDomain:'other-context-clock'},
   'different-target':{targetId:'other-window'},'coordinate-space':{coordinateSpace:'other-window-px'},
   'shifted-time':{startMs:145,endMs:149}
  };
  for(const [name,change] of Object.entries(mismatches)){
   const sample='event-'+name;
   await ingest(store,sample,await capture(sample),{...anchor,selection:{...anchor.selection,...change}});
  }
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  const hit=await pick(store,id),opened=await open(store)(...hit);
  const target=opened.target,event=target?.event;
  check(opened.status==='local'&&!opened.bytes&&target?.kind==='context_event'&&target.contextId===id&&
   target.admissionRevision===root.manifest.admissions['event:fixture-down']&&target.startMs===144&&target.endMs===149,
  'protected input event did not return its original admission and relative range');
  const expected=root.manifest.events.find(e=>e.eventId==='fixture-down');
  check(Object.keys(expected).filter(k=>k!=='timing').every(k=>event[k]===expected[k])&&
   Object.keys(expected.timing).every(k=>event.timing[k]===expected.timing[k])&&event.action==='down'&&event.routing==='pass_through'&&
   event.x===-12&&event.y===34&&event.timing.rawTicks==='9890000123'&&event.timing.lowerMs===2144&&event.timing.upperMs===2149,
  'original event coordinates or raw and mapped clocks changed');
  checks.push(`reopen returns the admitted input only, with coordinates -12/34, raw 9890000123 ns and observed [144,149] ms; manifest ${root.original.sha256}`);
  const unsupportedQueries=await Promise.all(['예약','녹화'].map(query=>search(store,unsupported,query)));
  if(!rejected){
   const claimed=unsupportedQueries[0].result.cards[0],verified=claimed&&await open(store)(unsupportedQueries[0].originalAccess,claimed);
   throw Error('unsupported input claim was accepted: '+JSON.stringify({
    cards:unsupportedQueries.flatMap(result=>result.result.cards).map(card=>({matchOrigin:card.matchOrigin,excerpt:card.excerpt})),
    originalStatus:verified?.status,observedAction:verified?.target?.event.action
   }));
  }
  check(rejected.message==='invalid_field'&&!await store.source(unsupported)&&
   unsupportedQueries.every(result=>result.result.cards.length===0),'unsupported observation claim remained searchable after reopening');
  checks.push('reservation and recording claims are rejected as input observations before protected Source storage and indexing');
  for(const name of Object.keys(mismatches)){
   check(absent(await open(store)(...await pick(store,'event-'+name)),'unverified_anchor'),'different input resolved: '+name);
  }
  checks.push('transient move, another event, raw or mapped clock, target, coordinate space and shifted range yield no verified target');
  imported=await openProtectedStore({database:importedDb,ownerId});await imported.recover(authority);
  await ingest(imported,id,root,anchor);
  imported.close();imported=await openProtectedStore({database:importedDb,ownerId});await imported.recover(authority);
  const copied=await pick(imported,id);
  check(!await imported.contextOriginal(id)&&await sha(await imported.original(id))===root.original.sha256&&
   absent(await open(imported)(...copied),'unverified_anchor'),'same-digest import acquired event provenance');
  checks.push('importing the byte-identical manifest without claimed Collection provenance leaves the event unverified');
  const peer=await openProtectedStore({database,ownerId:'fixture-other-owner'});
  try{
   const reads=await originalBytesDuring(async()=>{
    check(absent(await open(peer)(...hit),'denied'),'different owner opened event');
    check(absent(await open(store)(hit[0],{...hit[1],sourceId:'unknown-event-source'}),'denied'),'wrong source opened event');
    check(absent(await open(store)({...hit[0],generation:2},hit[1]),'stale'),'stale generation opened event');
   });
   check(reads===0,'out-of-scope event loaded original ciphertext');
  }finally{peer.close();}
  checks.push('foreign owner or Source and stale generation are refused before original reads');
  const corrected=await mutate(store,'correct-event',{type:'correct_text',source:await store.source(id),
   body:'정정한 예약 완료 메모',recordedAtMs:1794691000124});
  check(corrected.indexed&&absent(await open(store)(...hit),'stale'),'old revision returned event');
  const current=await pick(store,id,'예약');
  check(current[1].matchOrigin==='user_correction'&&(await open(store)(...current)).target?.event.eventId==='fixture-down',
   'current user correction was not separated from the original event');
  for(const [sourceId,entry,snapshot,type] of [[id,root,current,'delete'],[revoke,revokeRoot,await pick(store,revoke),'revoke']]){
   check((await open(store)(...snapshot)).status==='local','removal fixture had no original event');
   const gone=await mutate(store,type+'-'+sourceId,{type,source:await store.source(sourceId),recordedAtMs:1794691000125});
   check(gone.purged&&absent(await open(store)(...snapshot),'denied')&&(await search(store,sourceId)).result.cards.length===0&&
    !await store.contextOriginal(sourceId)&&!await store.stagedOriginal(entry.original.handle),'removed event or claim survived');
  }
  store.close();store=await openProtectedStore({database,ownerId});await store.recover(authority);
  check(absent(await open(store)(...current),'denied'),'reopen resurrected removed event');
  checks.push('revision stales the old card and durable delete or revoke removes the event and prevents reopening');
  return {passed:checks.length,failed:0,checks};
 }catch(error){return {passed:checks.length,failed:1,checks,error:String(error?.stack??error)};}
 finally{imported?.close();store?.close();await idb(indexedDB.deleteDatabase(database));await idb(indexedDB.deleteDatabase(importedDb));}
}
