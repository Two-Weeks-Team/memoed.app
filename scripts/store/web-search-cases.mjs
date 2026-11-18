import {createMemoedCore} from '../../adapters/web/memoed.mjs';
import {createMemoedSource} from '../../adapters/web/runtime.mjs';
import {createProtectedSourceSearch} from '../../adapters/web/store/projection-index.mjs';
import {originalBytesDuring} from './web-recovery-cases.mjs';
import {createProtectedOriginalResolver,createSourceStorePorts,openProtectedStore} from '../../adapters/web/store/protected-store.mjs';

const ownerId='owner-synthetic';
const sourceId='source-synthetic';
const text=new TextEncoder();
const authority={schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:0,tombstones:[]};
const check=(condition,message)=>{if(!condition)throw Error(message);};
const request=q=>new Promise((resolve,reject)=>{
 q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);
});

async function mutate(database,storeName,change){
 const db=await request(indexedDB.open(database));
 try{
  await new Promise((resolve,reject)=>{
   const tx=db.transaction(storeName,'readwrite');
   tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
   change(tx.objectStore(storeName));
  });
 }finally{db.close();}
}

async function apply(store,vectors,name,skipIndex=false){
 const scenario=vectors.scenarios.find(x=>x.name===name);
 const sourceId=scenario.begin.state.source.id;
 for(const step of scenario.steps){
  const effect=step.prepared.effect;
  if(skipIndex&&effect.kind==='apply_index')continue;
  await store.execute(effect,{sourceId,generation:1,originalBytes:text.encode(vectors.originalText)});
 }
}

async function withStore(operation){
 const database='memoed-web-search-'+crypto.randomUUID();
 let store;
 try{
  store=await openProtectedStore({database,ownerId});
  return await operation(store,database);
 }finally{store?.close();await request(indexedDB.deleteDatabase(database));}
}

async function rejects(fn,code){
 try{await fn();}
 catch(error){check(String(error).includes(code),'expected '+code+', received '+error);return;}
 throw Error('expected '+code);
}

async function activeKeyGate(vectors,wasm){
 await withStore(async(store,database)=>{
  await store.recover(authority);
  await apply(store,vectors,'ingest-a');
  const version=await store.rotateKey();
  const db=await request(indexedDB.open(database));
  let saved;
  try{saved=await request(db.transaction('keys').objectStore('keys').get([ownerId,version]));}
  finally{db.close();}
  await mutate(database,'keys',keys=>keys.delete([ownerId,version]));
  try{
   await rejects(()=>store.projections(),'KEY_MISSING_OR_INVALID');
   await rejects(()=>createProtectedSourceSearch({store,wasm})(spec('참고',[])),'KEY_MISSING_OR_INVALID');
  }finally{await mutate(database,'keys',keys=>keys.put(saved,[ownerId,version]));}
  check((await store.projections()).length===1,'old ciphertext unreadable after active key restoration');
 });
}

async function browserCore(){
 const wasm=await import('/target/web-pkg/memoed_wasm.js');
 await wasm.default();
 return {wasm,core:createMemoedCore(wasm)};
}

const spec=(query,sourceIds=[sourceId],extra={})=>({ownerId,sourceIds,query,limit:8,includeSamples:true,...extra});
function result(response){
 check(response?.ok===true,'Core failed: '+response?.error?.code);
 return response.result;
}
const invoke=(core,operation,fields)=>result(core({schemaVersion:1,operation,...fields}));

async function readRow(database,storeName,key){
 const db=await request(indexedDB.open(database));
 try{return await request(db.transaction(storeName).objectStore(storeName).get(key));}
 finally{db.close();}
}

async function lifecycle(vectors,wasm){
 await withStore(async(store,database)=>{
  const find=createProtectedSourceSearch({store,wasm});
  await rejects(()=>find(spec('참고')),'SEARCH_NOT_READY');
  const peerId='owner-synthetic-peer';
  const peer=await openProtectedStore({database,ownerId:peerId});
  try{
   await peer.recover({...authority,ownerId:peerId});
   const peerFind=createProtectedSourceSearch({store:peer,wasm});
   await store.recover(authority);
   await apply(store,vectors,'ingest-a');
   await rejects(()=>peerFind(spec('참고')),'INVALID_SEARCH_SCOPE');
   check(result(await peerFind(spec('참고',[sourceId],{ownerId:peerId}))).status==='no_matches','foreign owner returned an index hit');
   const invalid=[...Array(129)].map((_,i)=>'scope-'+i);
   await rejects(()=>find(spec('참고',invalid)),'INVALID_SEARCH_SCOPE');
   await rejects(()=>find(spec('한'.repeat(342))),'INVALID_SEARCH_QUERY');
   check(result(await find(spec('?!'))).status==='needs_query','empty Core terms did not preserve status');

   const key=[ownerId,'projection',sourceId];
   const stale=await readRow(database,'cache',key);
   const materialized=await originalBytesDuring(async()=>{
    const cards=result(await find(spec('합성 "참고"'))).cards;
    check(cards.length===1&&cards[0].matchOrigin==='original_text'&&cards[0].originalTextRange.endByte===6,
          'original card or range missing');
    check(result(await find(spec('합성 OR'))).status==='no_matches','raw query syntax changed meaning');
   });
   check(materialized===0,'search materialized original ciphertext');

   const damaged=structuredClone(stale);
   new Uint8Array(damaged.envelope.ciphertext)[0]^=1;
   await mutate(database,'cache',rows=>rows.put(damaged,key));
   try{await rejects(()=>find(spec('참고')),'PAYLOAD_AUTHENTICATION_FAILED');}
   finally{await mutate(database,'cache',rows=>rows.put(stale,key));}

   await apply(store,vectors,'correct-a',true);
   await mutate(database,'cache',rows=>rows.put(stale,key));
   check(result(await find(spec('참고'))).status==='no_matches','stale projection leaked');
   check(result(await find(spec('수정된'))).status==='no_matches','pending projection became searchable');
   await store.recover(authority);
   const card=result(await find(spec('수정된 계획'))).cards[0];
   check(card?.matchOrigin==='user_correction'&&card.version.rowRevision===2&&card.version.contentRevision===1&&
         card.correctionRevision===1&&card.originalTextRange===null,'recovered correction or revision mismatch');
   check(new TextDecoder().decode(await store.original(sourceId))===vectors.originalText,'correction changed original');

   const ciphertext=await readRow(database,'cache',key);
   const parts=Object.keys(ciphertext).sort().join(',');
   check(parts==='envelope,format,generation,id,keyVersion,kind,ownerId,rowRevision,sourceId'&&
         ciphertext.envelope.ciphertext instanceof ArrayBuffer,'unexpected persisted projection fields');
   const main=await readRow(database,'records',[ownerId,'correction',sourceId]);
   check(!JSON.stringify(main).includes('수정된 합성 계획'),'plaintext correction persisted');

   await apply(store,vectors,'hide-a');
   check(result(await find(spec('수정된'))).status==='no_matches','hidden source leaked');
   await apply(store,vectors,'unhide-a');
   check(result(await find(spec('수정된'))).status==='matches','unhide did not restore current projection');
   await apply(store,vectors,'delete-a');
   await store.recover(authority);
   check(result(await find(spec('수정된'))).status==='no_matches','deleted source rebuilt');
   await rejects(()=>store.original(sourceId),'ORIGINAL_UNAVAILABLE');
   await store.deleteAll();
   await store.recover(authority);
   check(await store.generation()===2&&result(await find(spec('수정된'))).status==='no_matches','erase generation barrier failed');
  }finally{peer.close();}
 });
}

async function recoveryAndPeerWrite(vectors,wasm){
 await withStore(async(reader,database)=>{
  const writer=await openProtectedStore({database,ownerId});
  try{
   await reader.recover(authority);
   await apply(reader,vectors,'ingest-revoke');
   const id='source-revoke',find=createProtectedSourceSearch({store:reader,wasm});
   const put=IDBObjectStore.prototype.put;
   let aborted=false;
   IDBObjectStore.prototype.put=function(...args){
    const request=put.apply(this,args);
    if(this.name==='cache'&&args[0].kind==='projection'){aborted=true;this.transaction.abort();}
    return request;
   };
   try{await rejects(()=>writer.recover(authority),'STORE_TRANSACTION_ABORTED');}
   finally{IDBObjectStore.prototype.put=put;}
   check(aborted,'fixture did not interrupt IndexedDB rebuild');
   await rejects(()=>find(spec('참고',[id])),'SEARCH_NOT_READY');
   await writer.recover(authority);

   let enter,release,held=false,read,write;
   const entered=new Promise(resolve=>{enter=resolve;});
   const resume=new Promise(resolve=>{release=resolve;});
   const decrypt=SubtleCrypto.prototype.decrypt;
   SubtleCrypto.prototype.decrypt=function(algorithm,...args){
    const identity=algorithm.additionalData&&JSON.parse(new TextDecoder().decode(algorithm.additionalData));
    if(!held&&identity?.kind==='projection'&&identity.sourceId===id){
     held=true;enter();
     return resume.then(()=>decrypt.call(this,algorithm,...args));
    }
    return decrypt.call(this,algorithm,...args);
   };
   try{
    const plan=spec('참고',[id]);
    read=find(plan);
    plan.sourceIds[0]='unscoped';
    plan.query='wrong';
    await Promise.race([entered,read.then(()=>{throw Error('query never entered the protected snapshot');})]);
    write=apply(writer,vectors,'revoke-b');
    const locks=await navigator.locks.query();
    check(locks.pending.some(lock=>lock.name==='memoed-store:'+database),'peer mutation escaped search lock');
    release();
    check(result(await read).cards[0]?.sourceId===id,'query input changed across await or peer revoked early');
    await write;
   }finally{
    release();
    SubtleCrypto.prototype.decrypt=decrypt;
    await Promise.allSettled([read,write]);
   }
   check(result(await find(spec('참고',[id]))).status==='no_matches','revoked source returned after commit');
   await rejects(()=>reader.original(id),'ORIGINAL_UNAVAILABLE');
  }finally{writer.close();}
 });
}

async function syntheticSource(vectors,id,body,fields={}){
 const bytes=text.encode(body);
 const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
 const base=structuredClone(vectors.source);
 return {...base,id,status:'origin_missing',original:{sha256,bytes:bytes.length,availability:'missing',handle:null},
  content:{...base.content,body,originalSha256:sha256,anchor:{kind:'text',startByte:0,endByte:bytes.length}},...fields};
}

async function applyMutation(store,core,runId,mutation){
 const source=mutation.source,id=source.id;
 let frame=invoke(core,'source_begin',{spec:{runId,clockDomain:'web-search',startedAtMs:10,stopAtMs:1000,mutation}});
 const fields=async f=>({state:f.state,expectedRevision:f.state.revision,nowMs:20,clockDomain:'web-search',
   authority:await store.authority(id,source.sourceEpoch,20)});
 while(frame.state.pending){
  const prepared=invoke(core,'source_prepare_effect',await fields(frame));
  const event=await store.execute(prepared.effect,{sourceId:id,generation:1});
  frame=invoke(core,'source_advance',{...await fields(prepared),event});
 }
}

const ingest=(store,core,source)=>applyMutation(store,core,'web-search-'+source.id,{type:'ingest',source});

async function twoCorrections(store,database,vectors,core){
 await store.recover(authority);
 await apply(store,vectors,'ingest-a');
 await apply(store,vectors,'correct-a');
 const key=[ownerId,'correction',sourceId];
 const older=await readRow(database,'records',key);
 await applyMutation(store,core,'web-search-correct-twice',{type:'correct_text',source:await store.source(sourceId),
   body:'두번째 정정 최신 본문',recordedAtMs:1794691000123});
 const newer=await readRow(database,'records',key);
 check(older.rowRevision===2&&newer.rowRevision===3,'fixture must establish two authentic revisions');
 return {key,older,newer};
}

async function replayedCorrection(vectors,wasm,core){
 await withStore(async(store,database)=>{
  const {key,older,newer}=await twoCorrections(store,database,vectors,core);
  const find=createProtectedSourceSearch({store,wasm});
  const latest=result(await find(spec('최신'))).cards[0];
  check(latest?.version.rowRevision===3&&latest.correctionRevision===2,'fixture must search the latest correction');

  await mutate(database,'records',rows=>rows.put(older,key));
  try{
   let error,hit;
   try{hit=result(await find(spec('계획'))).cards[0];}catch(cause){error=cause;}
   check(error?.message==='RECORD_BINDING_FAILED',
         'replayed correction result '+JSON.stringify({sourceId:hit?.sourceId,rowRevision:hit?.version.rowRevision,
                                                        correctionRevision:hit?.correctionRevision,excerpt:hit?.excerpt}));
  }finally{await mutate(database,'records',rows=>rows.put(newer,key));}
  check(result(await find(spec('최신'))).cards[0]?.correctionRevision===2,'restored latest correction lost');
 });
}

async function deletionWithReplayedCorrection(vectors,wasm,core){
 const failures=[];
 for(const mode of ['erase','server-tombstone'])await withStore(async(store,database)=>{
  const {key,older}=await twoCorrections(store,database,vectors,core);
  await apply(store,vectors,'ingest-delete');
  const peerId='owner-synthetic-peer',handle='original-synthetic';
  const peer=await openProtectedStore({database,ownerId:peerId});
  try{
   await peer.putOriginal({sourceId,handle,bytes:text.encode('peer original')});
   await mutate(database,'records',rows=>rows.put(older,key));
   const find=createProtectedSourceSearch({store,wasm});
   await rejects(()=>find(spec('계획')),'RECORD_BINDING_FAILED');
   try{
    if(mode==='erase'){await store.deleteAll();await store.recover(authority);}
    else {
     const bytes=await originalBytesDuring(()=>store.recover({...authority,sequence:1,
      tombstones:[{sourceId,sourceEpoch:4,rowRevision:4}]}));
     check(bytes===0,'authority purge materialized original ciphertext');
    }
   }catch(error){
    const {generation,deleting,ready}=await readRow(database,'meta',ownerId);
    failures.push({mode,generation,deleting,ready,error:error.message});
    return;
   }
   const marker=await store.tombstone(sourceId);
   check(marker?.rowRevision===4&&marker.sourceEpoch===4,'missing authenticated deletion marker');
   check(!await readRow(database,'records',key)&&!await readRow(database,'records',[ownerId,'original',handle]),
         'deletion kept replayed correction or original');
   check(result(await find(spec('최신'))).status==='no_matches','deleted revision reappeared');
   const decoder=new TextDecoder();
   check(decoder.decode(await peer.stagedOriginal(handle))==='peer original','deletion changed other owner original');
   if(mode==='server-tombstone')check(decoder.decode(await store.original('source-delete'))===vectors.originalText,
        'scoped tombstone changed unscoped original');
  }finally{peer.close();}
 });
 check(!failures.length,'replayed correction deletion '+JSON.stringify(failures));
}

async function deletionJournalWithReplayedCorrection(vectors,wasm,core){
 const failures=[];
 for(const type of ['delete','revoke'])await withStore(async(store,database)=>{
  const {key,older}=await twoCorrections(store,database,vectors,core);
  await apply(store,vectors,'ingest-delete');
  const current=await store.source(sourceId);
  const find=createProtectedSourceSearch({store,wasm});
  const resolve=createProtectedOriginalResolver({store,wasm});
  const response=await find(spec('최신'));
  const selected=result(response).cards[0];
  check(selected?.correctionRevision===2,'latest correction baseline');
  const clock=()=>20,clockDomain='web-journal-replay';
  const makeJournal=async(label,savePrepared,mutation={type,source:current,recordedAtMs:1794691000124})=>{
   const runId=`replay-${type}-${label}`;
   const begun=invoke(core,'source_begin',{spec:{runId,clockDomain,startedAtMs:10,stopAtMs:1000,
    mutation}});
   const prepared=invoke(core,'source_prepare_effect',{state:begun.state,expectedRevision:begun.state.revision,
    nowMs:clock(),clockDomain,authority:await store.authority(sourceId,current.sourceEpoch,clock())});
   check(prepared.effect.kind==='commit_source','Core did not prepare the Source update');
   const journal=store.journal(runId,sourceId,1);
   check(await journal.commit(0,begun),'commit authentic removal start');
   if(savePrepared)check(await journal.commit(begun.state.revision,prepared),'commit authentic prepared removal');
   return {runId,journal,begun,prepared};
  };
  const staged=await makeJournal('staged',true),newCommit=await makeJournal('new',false);
  const ordinary=await makeJournal('ordinary',true,{type:'correct_text',source:current,
   recordedAtMs:1794691000124,body:'새로운 합성 계획'});
  await mutate(database,'records',rows=>rows.put(older,key));
  await rejects(()=>find(spec('최신')),'RECORD_BINDING_FAILED');
  await rejects(()=>resolve(response.originalAccess,selected),'RECORD_BINDING_FAILED');
  await rejects(()=>ordinary.journal.load(ordinary.runId),'RECORD_BINDING_FAILED');
  await rejects(()=>store.execute(ordinary.prepared.effect,{sourceId,generation:1}),'RECORD_BINDING_FAILED');
  const steps=[
   ['authority',async()=> (await store.authority(sourceId,current.sourceEpoch,clock())).rowRevision===3],
   ['load',async()=> (await staged.journal.load(staged.runId))?.state.revision===staged.prepared.state.revision],
   ['commit',()=>newCommit.journal.commit(newCommit.begun.state.revision,newCommit.prepared)],
   ['claim',()=>staged.journal.claim(staged.prepared.effect.id,staged.prepared.state.revision)],
  ];
  const before=failures.length;
  for(const [step,operation] of steps){
   try{check(await operation(),'unexpected '+step+' result');}
   catch(error){failures.push({type,step,error:error.message});}
  }
  if(failures.length!==before)return;

  if(type==='delete'){
   const event=await store.execute(staged.prepared.effect,{sourceId,generation:1});
   check(event.receipt?.kind==='source_committed','individual tombstone was not committed');
   check((await resolve(response.originalAccess,selected)).status==='denied','tombstone allowed open before purge');
   await mutate(database,'records',rows=>rows.put(older,key));
  }
  // A new runtime reconciles both lost ACK and claim-before-execution. A
  // missing removal receipt allows another inspection, without a second write.
  const reopened=await openProtectedStore({database,ownerId});
  try{
   const ports=createSourceStorePorts({store:reopened,sourceId,generation:1,missingSourceEpoch:current.sourceEpoch,
    clock,original:async()=>{throw Error('deletion cannot stage an original');}});
   const effects=[];
   const makeRuntime=runId=>createMemoedSource({core,journal:reopened.journal(runId,sourceId,1),clock,clockDomain,ports:{...ports,
    execute(effect,context){effects.push(effect.kind);return ports.execute(effect,context);}}});
   let runtime=makeRuntime(staged.runId);
   await runtime.restore(staged.runId);
   await runtime.run();
   if(type==='revoke'){
    check(effects.join(',')==='query_receipt'&&runtime.view.canRetry,'missing receipt did not request explicit retry');
    await runtime.send({type:'retry'});
    await runtime.run();
    check(effects.join(',')==='query_receipt,query_receipt'&&!await reopened.tombstone(sourceId),
          'receipt retry repeated a destructive write');
    const runId='explicit-revoke-after-reconciliation';
    runtime=makeRuntime(runId);
    await runtime.start({runId,clockDomain,startedAtMs:10,stopAtMs:1000,
     mutation:{type,source:current,recordedAtMs:1794691000124}});
    await runtime.run();
   }
   const expected=type==='delete'?'query_receipt,apply_index':'query_receipt,query_receipt,commit_source,apply_index';
   check(effects.join(',')===expected&&runtime.view.purged,'unexpected effects after removal restart '+effects.join(','));
   check((await reopened.tombstone(sourceId))?.rowRevision===4,'removal tombstone lost');
   check(!await readRow(database,'records',key)&&!await readRow(database,'records',[ownerId,'original','original-synthetic']),
         'purge retained original or earlier correction');
   await reopened.recover(authority);
   const reopenFind=createProtectedSourceSearch({store:reopened,wasm});
   check(result(await reopenFind(spec('최신'))).status==='no_matches','purged Source returned in search');
   check(new TextDecoder().decode(await reopened.original('source-delete'))===vectors.originalText,'unrelated original changed');
  }finally{reopened.close();}
 });
 check(failures.length===0,'replayed correction before durable removal '+JSON.stringify(failures));
}

async function parity(vectors,wasm,core){
 const golden=await fetch('/packages/index/tests/retrieval-cases.json').then(r=>r.json());
 await withStore(async store=>{
  await store.recover(authority);
  const find=createProtectedSourceSearch({store,wasm});
  for(const c of golden.cases){
   const source=await syntheticSource(vectors,c.id,c.body);
   await ingest(store,core,source);
   const plan=spec(c.query,[c.id]);
   const output=result(await find(plan));
   const expected=invoke(core,'source_search',{spec:plan,sources:[source]});
   check(JSON.stringify(output)===JSON.stringify(expected),'Web/Core parity '+c.id);
   const range=output.cards[0]?.matchRange;
   const tuple=range?[range.startByte,range.endByte,range.startUtf16,range.endUtf16]:null;
   check(JSON.stringify(tuple)===JSON.stringify(c.range),'golden UTF-8/UTF-16 offsets '+c.id);
  }
  const audio=await syntheticSource(vectors,'audio','ＰＡＲＫＩＮＧ 주차는',{kind:'audio',origin:'own_capture'});
  audio.content={...audio.content,method:'asr',purpose:'own_record',anchor:{kind:'audio',startMs:1000,endMs:3000}};
  const web=await syntheticSource(vectors,'web','parking 주차 참고 글',{kind:'web',origin:'shared'});
  for(const source of [audio,web])await ingest(store,core,source);
  const plan=spec('parking　주차가',['web','audio']);
  const mixed=result(await find(plan));
  check(JSON.stringify(mixed)===JSON.stringify(invoke(core,'source_search',{spec:plan,sources:[audio,web]}))&&
    mixed.cards.map(card=>card.purpose).join(',')==='own_record,reference'&&
    mixed.cards[0].originalAnchor.startMs===1000&&mixed.cards[1].visitStatus==='unconfirmed',
    'own speech and reference article provenance');
 });
}

async function largeScope(vectors,wasm,core){
 await withStore(async store=>{
  await store.recover(authority);
  const ids=Array.from({length:128},(_,i)=>'scope-'+String(i).padStart(3,'0'));
  for(const [i,id] of ids.entries()){
   const prefix=i===0||i===64?'needle needle duplicate ':i<=80&&i%8===0?'needle distinct '+i:'absent '+i;
   const source=await syntheticSource(vectors,id,prefix.padEnd(32_768,'"'));
   if(i===127)source.content=null;
   await ingest(store,core,source);
  }
  const find=createProtectedSourceSearch({store,wasm}),plan=spec('needle',[...ids].reverse());
  const ranked=result(await find(plan));
  const expected=Array.from({length:8},(_,i)=>ids[i*8]);
  check(ranked.cards.map(card=>card.sourceId).join(',')===expected.join(',')&&
    ranked.duplicateLineageCount===1&&ranked.sourcesWithoutText===1&&ranked.truncated,'128-source global rank and coverage');
  const timeFilter=invoke(core,'time_range',{precision:'day',local:'2026-11-18',zone:'Etc/UTC'});
  const timed=result(await find({...plan,timeFilter}));
  check(timed.status==='no_matches'&&timed.unknownTimeCount===11&&timed.sourcesWithoutText===1,'batch time and missing-text coverage');
 });
}

async function originalOpen(vectors,wasm,core){
 await withStore(async(store,database)=>{
  const reader=await openProtectedStore({database,ownerId});
  const find=createProtectedSourceSearch({store:reader,wasm});
  const resolve=createProtectedOriginalResolver({store:reader,wasm});
  const select=async(query,id=sourceId)=>{
   const response=await find(spec(query,[id]));
   const card=result(response).cards[0];
   check(card,'missing search card '+id);
   return [response.originalAccess,card];
  };
  try{
   await reader.recover(authority);
   await apply(store,vectors,'ingest-a');
   await apply(store,vectors,'ingest-delete');
   await apply(store,vectors,'ingest-revoke');
   const before=await select('참고');
   // The correction commit is queued ahead of an open from the old hit.
   const corrected=apply(store,vectors,'correct-a');
   const stale=await resolve(...before);
   await corrected;
   check(stale.status==='stale'&&!stale.target,'old search opened after correction: '+JSON.stringify(stale));
   const after=await select('수정된');
   const edited=await resolve(...after);
   check(edited.status==='local'&&edited.target.quote===vectors.originalText,'correction opened its own text');
   const discarded=await originalBytesDuring(async()=>{
    check((await resolve({...after[0],generation:2},after[1])).status==='stale','foreign generation opened');
    check((await resolve({...after[0],ownerId:'peer-owner'},after[1])).status==='denied','foreign owner opened');
    await rejects(()=>resolve(after[0],{...after[1],originalSha256:'0'.repeat(64)}),'original_mismatch');
   });
   check(discarded===0,'failed scope/revision read original ciphertext');

   const note='\ufeff앞😀 Cafe\u0301 주차 뒤',quote='Cafe\u0301 주차';
   const content=invoke(core,'text_content',{sourceKind:'web',contentRevision:1,purpose:'reference',
    text:note,range:{startByte:11,endByte:24}}).content;
   const web={...structuredClone(vectors.source),id:'web-original',kind:'web',content,original:{
    sha256:content.originalSha256,bytes:text.encode(note).length,availability:'local',handle:'web-original'}};
   await store.putOriginal({sourceId:web.id,handle:web.original.handle,bytes:text.encode(note)});
   await ingest(store,core,web);
   const webHit=await select('café',web.id);
   const opened=await resolve(...webHit);
   const target=opened.target;
   check(content.body===quote&&opened.status==='local'&&target.quote==='Cafe\u0301'&&target.startByte===11&&
     target.endByte===17&&target.startUtf16===5&&target.endUtf16===10,'original Web UTF-8/UTF-16 quote');
   const assetKey=[ownerId,'original','web-original'],asset=await readRow(database,'records',assetKey);
   const damaged=structuredClone(asset);
   new Uint8Array(damaged.envelope.ciphertext)[0]^=1;
   await mutate(database,'records',rows=>rows.put(damaged,assetKey));
   try{await rejects(()=>resolve(...webHit),'PAYLOAD_AUTHENTICATION_FAILED');}
   finally{await mutate(database,'records',rows=>rows.put(asset,assetKey));}

   const remote=await syntheticSource(vectors,'remote-original','다른 기기 참고');
   remote.status='active';
   remote.original.availability='other_device';
   await ingest(store,core,remote);
   await apply(store,vectors,'ingest-missing');
   check((await resolve(...await select('참고',remote.id))).status==='other_device','other device became local');
   check((await resolve(...await select('참고','source-missing'))).status==='missing','missing original became local');

   const shared={...web,id:'shared-original',origin:'shared',original:{...web.original,handle:'shared-original'}};
   await store.putOriginal({sourceId:shared.id,handle:shared.original.handle,bytes:text.encode(note)});
   await ingest(store,core,shared);
   const shareHit=await select('café',shared.id);
   const sharedRead=await originalBytesDuring(async()=>{
    const unavailable=await resolve(...shareHit);
    check(unavailable.status==='denied'&&!unavailable.target,'shared original opened without current entitlement');
   });
   check(sharedRead===0,'shared original ciphertext read without current entitlement');

   const removed=await select('참고','source-delete'),revoked=await select('참고','source-revoke');
   for(const [name,hit] of [['delete-b',removed],['revoke-b',revoked]]){
    const step=vectors.scenarios.find(x=>x.name===name).steps[0];
    check(step.prepared.effect.kind==='commit_source','expected first tombstone barrier');
    const mutation=store.execute(step.prepared.effect,{sourceId:hit[1].sourceId,generation:1});
    const access=await resolve(...hit);
    await mutation;
    check(access.status==='denied'&&!access.target,'known deletion or revocation opened before purge');
   }
   reader.close();
   const fresh=await openProtectedStore({database,ownerId});
   try{
    const reopen=createProtectedOriginalResolver({store:fresh,wasm});
    await rejects(()=>reopen(...webHit),'SEARCH_NOT_READY');
    await fresh.recover(authority);
    check((await reopen(...webHit)).target.quote==='Cafe\u0301','reopen lost original anchor');
    check((await reopen(...removed)).status==='denied'&&(await reopen(...revoked)).status==='denied','reopen revived access');
   }finally{fresh.close();}
  }finally{reader.close();}
 });
}

async function largeOriginalOpen(vectors,wasm,core){
 await withStore(async store=>{
  await store.recover(authority);
  const find=createProtectedSourceSearch({store,wasm});
  const resolve=createProtectedOriginalResolver({store,wasm});
  const quote='Cafe\u0301',suffix='옛😀 '+quote+' 주차';
  const nearLimit=4*1024*1024-512;
  const failures=[];
  for(const [id,prefix] of [['large-plain','a'.repeat(nearLimit)],['large-escaped','"\\'.repeat(nearLimit/4)]]){
   const original=prefix+suffix,bytes=text.encode(original),offset=prefix.length;
   const content=invoke(core,'text_content',{sourceKind:'web',contentRevision:1,purpose:'reference',
    text:original,range:{startByte:offset,endByte:bytes.length}}).content;
   const source={...structuredClone(vectors.source),id,kind:'web',content,original:{
    sha256:content.originalSha256,bytes:bytes.length,availability:'local',handle:id}};
   await store.putOriginal({sourceId:id,handle:id,bytes});
   await ingest(store,core,source);
   const response=await find(spec('café',[id]));
   const resultCard=result(response).cards[0];
   check(resultCard?.sourceId===id,'large original search missed '+id);
   let opened;
   try{opened=await resolve(response.originalAccess,resultCard);}
   catch(error){failures.push({id,bytes:bytes.length,error:String(error)});continue;}
   check(opened.status==='local'&&opened.target.quote===quote&&opened.target.startByte===offset+8&&
         opened.target.endByte===offset+14&&opened.target.startUtf16===offset+4&&opened.target.endUtf16===offset+9,
         'exact original bounds near the serialized limit: '+id);
  }
  check(failures.length===0,'near-limit original open '+JSON.stringify(failures));
 });
}

export async function searchRestartStage(stage){
 const {wasm}=await browserCore();
 const vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
 const store=await openProtectedStore({database:'memoed-search-restart-fixture',ownerId});
 const find=createProtectedSourceSearch({store,wasm});
 try{
  if(stage==='seed-search'){
   await store.recover(authority);
   await apply(store,vectors,'ingest-a');
   await apply(store,vectors,'correct-a',true);
   check(result(await find(spec('참고'))).status==='no_matches','superseded result persisted');
  }else{
   await rejects(()=>find(spec('수정된')),'SEARCH_NOT_READY');
   await store.recover(authority);
   const card=result(await find(spec('수정된 계획'))).cards[0];
   check(card?.version.rowRevision===2&&card.matchOrigin==='user_correction','restart lost current correction');
   check(result(await find(spec('참고'))).status==='no_matches','restart exposed old projection');
  }
  return {passed:true,stage};
 }finally{store.close();}
}

export async function searchCases(){
 const vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
 const {wasm,core}=await browserCore();
 const checks=[];
 try{
  await originalOpen(vectors,wasm,core);
  checks.push('search opens exact protected originals and fences correction, deletion, revocation and reopen');
  await largeOriginalOpen(vectors,wasm,core);
  checks.push('stored originals near the JSON limit open with exact offsets, including escaped text');
  await activeKeyGate(vectors,wasm);
  checks.push('active key loss closes read gate for an older projection and empty scope');
  await replayedCorrection(vectors,wasm,core);
  checks.push('authenticated old correction envelope cannot appear under a new revision');
  await deletionWithReplayedCorrection(vectors,wasm,core);
  checks.push('erase and server tombstone purge a replayed layer without changing other owners');
  await deletionJournalWithReplayedCorrection(vectors,wasm,core);
  checks.push('durable journal can delete or revoke despite a replayed correction and recover a lost receipt');
  await lifecycle(vectors,wasm);
  checks.push('owner, limits, correction, revision, delete, generation and zero original reads');
  await recoveryAndPeerWrite(vectors,wasm);
  checks.push('aborted rebuild gates stale readers and peer revocation is serialized with search');
  await parity(vectors,wasm,core);
  checks.push('9 common normalized anchor cases plus own speech/reference parity');
  await largeScope(vectors,wasm,core);
  checks.push('128-source UTF-8 bounded global rank, lineage and time/coverage');
  return {passed:checks.length,failed:0,checks};
 }catch(error){return {passed:checks.length,failed:1,checks,error:String(error.stack??error)};}
}
