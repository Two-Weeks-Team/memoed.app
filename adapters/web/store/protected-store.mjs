import {utf8,decode,digest,opaque,revision,canonical,newKey,validKey,encrypt,decrypt} from './key-store.mjs';
import {SourceJournal} from './source-journal.mjs';
import {ProjectionIndex} from './projection-index.mjs';
import {videoTarget} from './video-original.mjs';
import {createMemoedCore} from '../memoed.mjs';

const STORES=['meta','keys','records','cache','nonces'];
const SOURCE_INDEX='byOwnerSource';
const SOURCE_KEY=['ownerId','sourceId'];
// Record key components are strings, which sort before the upper array bound.
const keyPrefix=key=>IDBKeyRange.bound(key,[...key,[]],false,true);
const removed=source=>['deleted','access_revoked'].includes(source.status);
const version=s=>s?({rowRevision:s.rowRevision,contentRevision:s.contentRevision,sourceEpoch:s.sourceEpoch}):null;
const equal=(a,b)=>canonical(a)===canonical(b);
const assert=(condition,code)=>{if(!condition)throw Error(code);};
const resolveOriginal=Symbol('resolveOriginal');
const storeContext=Symbol('storeContext');
const syncReceiver=Symbol('syncReceiver');
const contextImageMaxBytes=100*1024*1024;
async function photoTarget(bytes,rect){
 // The supported standalone format is JPEG. Decode the authenticated bytes
 // with their own orientation before interpreting any stored coordinates.
 if(bytes[0]!==0xff||bytes[1]!==0xd8||bytes[2]!==0xff)return null;
 let bitmap;
 try{bitmap=await createImageBitmap(new Blob([bytes],{type:'image/jpeg'}),{imageOrientation:'from-image'});}
 catch{return null;}
 try{
  const {width,height}=bitmap;
  const pixelRange=rect??{x:0,y:0,width,height};
  if(!width||!height||pixelRange.x+pixelRange.width>width||pixelRange.y+pixelRange.height>height)return null;
  return {kind:'photo',mimeType:'image/jpeg',orientation:'from-image',coordinateSpace:'oriented_image_pixels',
   rasterWidth:width,rasterHeight:height,pixelRange};
 }finally{bitmap.close();}
}
// Copy the accepted view, including its offset/length. Invalid inputs retain
// their normal validation path; no caller-owned backing buffer crosses await.
const ownedBytes=value=>value instanceof Uint8Array?new Uint8Array(value):value;
const scopes=['original','derived_text','evidence','index','artifacts','corrections','temporary','journal','notifications'];
const safeRemovedSource=(s,sourceId)=>s?.id===sourceId&&removed(s)&&
 ['original','content','correction','sourceDeclaredAt'].every(k=>s[k]==null);
function tombstoneCommit(e,sourceId){
 return e.kind==='commit_source'&&safeRemovedSource(e.source,sourceId)&&
  safeRemovedSource(JSON.parse(e.sourceJson),sourceId)&&e.outbox?.projection?.searchKey===''&&!e.outbox.projection.indexable;
}
function tombstoneJournal(result,sourceId){
 const safeEffect=e=>!e||e.kind==='query_receipt'||tombstoneCommit(e,sourceId)||
  (e.kind==='apply_index'&&e.sourceId===sourceId&&e.removeOriginal===true&&e.projection?.searchKey===''&&!e.projection.indexable);
 const s=result?.state;
 return safeRemovedSource(s?.source,sourceId)&&[s.pending,s.uncertain,s.retry,...(s.outbox??[]).map(x=>x.effect),result.effect,...(result.effects??[])].every(safeEffect);
}


function journalEffects(result){const s=result.state;return [s.pending,s.uncertain,s.retry,result.effect,...(result.effects??[]),...(s.outbox??[]).map(x=>x.effect)].filter(Boolean);}
async function deletionReceipt(e){
 const receiptId='r:'+await digest(utf8.encode(e.idempotencyKey));
 if(e.kind==='commit_source')return {kind:'source_committed',sourceSha256:e.sourceSha256,outboxSha256:e.outboxSha256,version:e.outbox.version,receiptId};
 if(e.kind==='apply_index')return {kind:'index_applied',projectionSha256:e.projectionSha256,version:e.version,receiptId,purgedScopes:e.purgeScopes};
 return null;
}
function controlOutcome(record,effects,receipts){
 const effect=record.effect,event=record.event;
 if(!effect||!event||!equal(effects.get(effect.id),effect)||event.effectId!==effect.id)return false;
 const query=effect.kind==='query_receipt',receipt=receipts.get(query?effect.targetKey:effect.idempotencyKey)?.receipt;
 if(query&&equal(event,{type:'receipt_absent',effectId:effect.id}))return true;
 return !!receipt&&equal(event,{type:query?'receipt_found':'receipt',effectId:effect.id,receipt});
}

function openDatabase(name) {
 return new Promise((resolve,reject)=>{
  const q=indexedDB.open(name,2);let blocked=false,unsupported=false;
  const missingStores=()=>STORES.some(n=>!q.result.objectStoreNames.contains(n));
  q.onupgradeneeded=event=>{
   if(event.oldVersion===0)for(const name of STORES)q.result.createObjectStore(name);
   if(missingStores()){unsupported=true;q.transaction.abort();return;}
   // IndexedDB backfills the index in this upgrade transaction. The
   // existing keys, envelopes and encrypted Store schema stay unchanged.
   q.transaction.objectStore('records').createIndex(SOURCE_INDEX,SOURCE_KEY);
  };
  q.onsuccess=()=>{
   const db=q.result;
   if(blocked){db.close();return;}
   if(!missingStores()){
    const records=db.transaction('records').objectStore('records');
    if(records.indexNames.contains(SOURCE_INDEX)){
     const index=records.index(SOURCE_INDEX);
     if(!index.unique&&!index.multiEntry&&equal(index.keyPath,SOURCE_KEY)){resolve(db);return;}
    }
   }
   db.close();reject(Error('UNSUPPORTED_STORE_SCHEMA'));
  };
  q.onerror=()=>reject(unsupported?Error('UNSUPPORTED_STORE_SCHEMA'):q.error);
  q.onblocked=()=>{blocked=true;reject(Error('STORE_UPGRADE_BLOCKED'));};
 });
}
export async function openProtectedStore({database='memoed-protected-v1',ownerId}) {
 opaque(ownerId);assert(typeof database==='string'&&database.length>0&&database.length<=128,'INVALID_DATABASE');
 assert(globalThis.indexedDB&&globalThis.crypto?.subtle&&globalThis.navigator?.locks,'PROTECTED_STORAGE_UNAVAILABLE');
 const db=await openDatabase(database),store=new ProtectedStore(db,database,ownerId);
 try{await store.initialize();return store;}catch(error){store.close();throw error;}
}
/** Thin port for createMemoedSource. A Shell supplies its monotonic clock and
 * original loader; no provider, consent policy or retry lives in the Store. */
export function createSourceStorePorts({store,sourceId,generation,missingSourceEpoch,clock,original,signal}) {
 opaque(sourceId);revision(generation);revision(missingSourceEpoch);assert(typeof clock==='function'&&typeof original==='function','SOURCE_PORT_DEPENDENCIES_REQUIRED');
 return {
  async authority(){return store.authority(sourceId,missingSourceEpoch,clock());},
  async execute(effect,context){effect=structuredClone(effect);signal?.throwIfAborted();context?.signal?.throwIfAborted();const originalBytes=effect.kind==='stage_original'?ownedBytes(await original(effect.original.handle)):undefined;signal?.throwIfAborted();context?.signal?.throwIfAborted();return store.execute(effect,{sourceId,generation,originalBytes});}
 };
}

/** Resolve a card and its originalAccess snapshot from protected search. */
export function createProtectedOriginalResolver({store,wasm}){
 const core=createMemoedCore(wasm);
 const resolve=(request,bytes)=>{
  if(bytes===undefined)return core(request);
  const withOriginal=createMemoedCore({process_bytes:input=>wasm.process_original_bytes(input,bytes)});
  return withOriginal(request);
 };
 return (access,card)=>store[resolveOriginal](access,card,resolve);
}

/** Persist the Collection runtime's claimed StoreContext effect. Acquisition
 * commands and loading the already acquired originals remain host I/O. */
export function createProtectedCollectionStorePorts({store,wasm,contextId,generation,acquisition,original,signal}){
 opaque(contextId);revision(generation);
 const core=createMemoedCore(wasm);
 return {authority:()=>acquisition.authority(),async execute(effect,context){
  effect=structuredClone(effect);
  if(effect.kind!=='store_context')return acquisition.execute(effect,context);
  const signalCheck=()=>{signal?.throwIfAborted();context?.signal?.throwIfAborted();};
  return store[storeContext](effect,contextId,generation,core,original,signalCheck);
 }};
}

/**
 * The authenticated Shell supplies server authority and any staged originals.
 * The returned reader accepts no caller-supplied Store watermark or receipt.
 */
export function createProtectedSyncReceiver({store, wasm, scope, generation, clock=Date.now}) {
 const target = structuredClone(scope);
 assert(target?.ownerId === store.ownerId, 'FOREIGN_SYNC_OWNER');
 revision(generation);
 const core = createMemoedCore(wasm);
 return ({authority, publication, connectedAtMs, sourceId, originals=[]}) => {
  const input = {scope: target, authority: structuredClone(authority), connectedAtMs};
  const staged = new Map();
  let payload, inputError;
  try {
   payload = structuredClone(publication);
   assert(Array.isArray(originals) && originals.length <= 8, 'INVALID_SYNC_ORIGINALS');
   if (sourceId !== undefined) opaque(sourceId);
   let size = 0;
   for (const item of originals) {
    assert(typeof item?.sourceId === 'string', 'INVALID_SYNC_ORIGINALS');
    const id = opaque(item.sourceId);
    const bytes = item.bytes;
    assert(bytes instanceof Uint8Array && !staged.has(id), 'INVALID_SYNC_ORIGINALS');
    size += bytes.byteLength;
    assert(size <= contextImageMaxBytes, 'PAYLOAD_TOO_LARGE');
    staged.set(id, ownedBytes(bytes));
   }
  } catch (error) {
   inputError = error;
  }
  return store[syncReceiver](input, generation, core, clock, {payload, inputError, staged, sourceId});
 };
}

class ProtectedStore {
 #db;#database;#owner;#closed=false;#recovering=true;
 constructor(db,database,owner){this.#db=db;this.#database=database;this.#owner=owner;db.onversionchange=()=>this.close();}
 get ownerId(){return this.#owner;}
 close(){this.#closed=true;this.#db.close();}
 async #lock(operation){
  assert(!this.#closed,'STORE_CLOSED');
  return navigator.locks.request('memoed-store:'+this.#database,async()=>{assert(!this.#closed,'STORE_CLOSED');return operation();});
 }
 #tx(names,mode,operation){
  return new Promise((resolve,reject)=>{
   let output;const t=this.#db.transaction(names,mode,mode==='readwrite'?{durability:'strict'}:undefined);
   t.oncomplete=()=>resolve(output);t.onabort=()=>reject(t.error??Error('STORE_TRANSACTION_ABORTED'));t.onerror=()=>{};
   try{operation(t,x=>{output=x;});}catch(error){t.abort();reject(error);}
  });
 }
 #get(name,key){return this.#tx([name],'readonly',(t,done)=>{const q=t.objectStore(name).get(key);q.onsuccess=()=>done(q.result);});}
 #all(name){return this.#tx([name],'readonly',(t,done)=>{const q=t.objectStore(name).getAll();q.onsuccess=()=>done(q.result.filter(x=>x.ownerId===this.#owner));});}
 #recordKey(kind,id){return [this.#owner,kind,id];}
 #ownsRecordKey(key){return Array.isArray(key)&&key.length===3&&key[0]===this.#owner;}
 #recordKeys(query,index){
  return this.#tx(['records'],'readonly',(t,done)=>{
   const records=t.objectStore('records');
   const q=(index?records.index(index):records).getAllKeys(query);
   q.onsuccess=()=>done(q.result.filter(key=>this.#ownsRecordKey(key)));
  });
 }
 async #meta(){const m=await this.#get('meta',this.#owner);assert(m?.schemaVersion===1&&m.policyVersion===1,'UNSUPPORTED_STORE_SCHEMA_OR_POLICY');return m;}
 async #putMeta(meta){await this.#tx(['meta'],'readwrite',t=>t.objectStore('meta').put(meta,this.#owner));}
 #ownerRows(t,done){
  const names=['keys','records','cache','nonces'];let remaining=names.length,occupied=false;
  for(const name of names){const q=t.objectStore(name).openCursor();q.onsuccess=()=>{
   const cursor=q.result;
   if(cursor){const key=cursor.key;if(key===this.#owner||(Array.isArray(key)&&key[0]===this.#owner)||cursor.value?.ownerId===this.#owner)occupied=true;else{cursor.continue();return;}}
   if(--remaining===0)done(occupied);
  };}
 }
 async initialize(){return this.#lock(async()=>{
  const meta=await this.#get('meta',this.#owner);
  if(!meta){
   const existing=await this.#tx(['keys','records','cache','nonces'],'readonly',(t,done)=>this.#ownerRows(t,done));
   assert(!existing,'KEY_OR_METADATA_MISSING');
   const candidate=await newKey(),nonce=crypto.getRandomValues(new Uint8Array(12));
   const identity={format:1,keyVersion:1,ownerId:this.#owner,kind:'sentinel',id:'store',rowRevision:1,generation:1,sourceId:'store'};
   const sentinel={...identity,envelope:await encrypt(candidate.key,nonce,identity,utf8.encode('memoed-protected-store-v1'))};
   // Until this strict transaction commits, neither this fresh key nor any
   // identity using it is durable. An aborted attempt cannot reuse its key/IV.
   // Existing-key nonce reservations in #seal remain durable before encryption.
   await this.#tx(STORES,'readwrite',t=>this.#ownerRows(t,occupied=>{
    if(occupied){t.abort();return;}
    t.objectStore('keys').add({...candidate,nextNonce:1},[this.#owner,1]);
    t.objectStore('nonces').add(true,[this.#owner,1,[...nonce]]);
    t.objectStore('records').add(sentinel,this.#recordKey('sentinel','store'));
    t.objectStore('meta').add({schemaVersion:1,policyVersion:1,generation:1,activeKey:1,ready:false,sequence:0},this.#owner);
   }));
  }
  const m=await this.#meta();validKey(await this.#get('keys',[this.#owner,m.activeKey]));
  const sentinel=await this.#read('sentinel','store');assert(sentinel&&decode.decode(sentinel.bytes)==='memoed-protected-store-v1','STORE_SENTINEL_MISSING');
  // Every connection starts closed to derived reads. Explicit reconciliation
  // validates the current authority before any cache can be opened.
  await this.#putMeta({...m,ready:false});
 });}
 async #seal(kind,id,rowRevision,generation,bytes,sourceId=id,maxBytes){
  opaque(id);opaque(sourceId);revision(rowRevision);revision(generation);
  const m=await this.#meta(),keyId=[this.#owner,m.activeKey];
  let allocated;
  const nonce=crypto.getRandomValues(new Uint8Array(12));
  // Random IV plus durable unique ledger reservation; restoring an old key
  // counter cannot deterministically repeat an IV. Never release on rollback.
  await this.#tx(['keys','nonces'],'readwrite',t=>{
   const s=t.objectStore('keys'),q=s.get(keyId);q.onsuccess=()=>{
    try{const k=validKey(q.result);revision(k.nextNonce,true);assert(k.nextNonce<Number.MAX_SAFE_INTEGER,'KEY_NONCE_EXHAUSTED');allocated={...k};s.put({...k,nextNonce:k.nextNonce+1},keyId);t.objectStore('nonces').add(true,[this.#owner,m.activeKey,[...nonce]]);}catch{t.abort();}
   };
  });
  assert(allocated,'KEY_UNAVAILABLE');
  const identity={format:1,keyVersion:m.activeKey,ownerId:this.#owner,kind,id,rowRevision,generation,sourceId};
  return {...identity,envelope:await encrypt(allocated.key,nonce,identity,bytes,maxBytes)};
 }
 async #unseal(row){
  assert(row?.ownerId===this.#owner,'FOREIGN_RECORD');
  const {envelope,...identity}=row;
  assert(envelope?.nonce?.byteLength===12,'INVALID_ENVELOPE');
  assert(await this.#get('nonces',[this.#owner,row.keyVersion,[...envelope.nonce]]),'NONCE_LEDGER_MISSING');
  const key=validKey(await this.#get('keys',[this.#owner,row.keyVersion])).key;
  return {...row,bytes:await decrypt(key,envelope,identity)};
 }
 async #read(kind,id,cache=false){
  const row=await this.#get(cache?'cache':'records',this.#recordKey(kind,id));
  if(row)assert(row.kind===kind&&row.id===id,'RECORD_BINDING_FAILED');
  return row?this.#unseal(row):null;
 }
 async #json(kind,id){const r=await this.#read(kind,id);return r?JSON.parse(decode.decode(r.bytes)):null;}
 async #boundRecord(kind,id,sourceId){
  const row=await this.#read(kind,id);
  assert(row?.sourceId===sourceId,'RECORD_BINDING_FAILED');
  return JSON.parse(decode.decode(row.bytes));
 }
 async #scoped(kind,id,sourceId){const r=await this.#read(kind,id);if(!r)return null;assert(r.sourceId===sourceId,'FOREIGN_JOURNAL');return JSON.parse(decode.decode(r.bytes));}
 async #write(rows,deletions=[],cacheRows=[]){
  await this.#tx(['records','cache'],'readwrite',t=>{
   for(const [kind,id] of deletions)t.objectStore('records').delete(this.#recordKey(kind,id));
   for(const r of rows)t.objectStore('records').put(r,this.#recordKey(r.kind,r.id));
   for(const r of cacheRows)t.objectStore('cache').put(r,this.#recordKey(r.kind,r.id));
  });
 }
 async #syncProjectionKeys(scopeId) {
  const rows = await this.#recordKeys([this.#owner, scopeId], SOURCE_INDEX);
  return rows.filter(row => row[1] === 'sync_original' || row[1] === 'sync_projection');
 }
 async [syncReceiver](input, generation, core, clock, {payload, inputError, staged, sourceId}) {
  return this.#lock(async () => {
   await this.#assertGeneration(generation);
   const id = await digest(utf8.encode(canonical(input.scope)));
   assert(!await this.#tombstone(id), 'SYNC_SCOPE_REMOVED');
   const workspaceId = await digest(utf8.encode(canonical(['sync', this.#owner, input.scope.workspaceId])));
   const memberId = source => digest(utf8.encode(canonical([id, source])));
   const syncRow = async (kind, key) => {
    const row = await this.#read(kind, key);
    assert(!row || row.sourceId === key && row.generation === generation, 'SYNC_STORE_BINDING_FAILED');
    return row;
   };
   const workspaceRow = await syncRow('sync_workspace', workspaceId);
   const stateRow = await syncRow('sync_state', id);
   let projectionRow, projectionDamaged = false;
   try {
    projectionRow = await this.#read('sync_projection', id);
   } catch (error) {
    if (!['INVALID_ENVELOPE', 'PAYLOAD_AUTHENTICATION_FAILED', 'RECORD_BINDING_FAILED'].includes(error.message)) throw error;
    projectionDamaged = true;
   }
   const workspace = workspaceRow ? JSON.parse(decode.decode(workspaceRow.bytes)) : null;
   let saved = stateRow ? JSON.parse(decode.decode(stateRow.bytes)) : null;
   assert(!workspaceRow || workspace?.sequence === workspaceRow.rowRevision, 'SYNC_STORE_BINDING_FAILED');
   assert(!stateRow || saved?.watermark?.sequence === stateRow.rowRevision, 'SYNC_STORE_BINDING_FAILED');
   if (projectionRow) {
    projectionDamaged = !(saved?.receipt && projectionRow.sourceId === id && projectionRow.generation === generation &&
     projectionRow.rowRevision === stateRow.rowRevision && equal(saved.receipt.authorityWatermark, saved.watermark) &&
     await digest(projectionRow.bytes) === saved.receipt.projectionSha256);
   }
   if (!projectionRow && saved?.receipt) projectionDamaged = true;
   let projection = projectionRow && !projectionDamaged ? JSON.parse(decode.decode(projectionRow.bytes)) : null;

   const decide = publication => {
    const response = core({schemaVersion: 1, operation: 'source_sync_receive', input: {
     ...input, publication, nowMs: clock(), watermark: saved?.watermark ?? null,
     applied: projection ? saved?.receipt ?? null : null,
    }});
    assert(response.ok, response.error?.code ?? 'SYNC_CORE_REJECTED');
    return response.result;
   };
   const seal = (kind, key, sequence, value, ownerSource=id) => this.#seal(
    kind, key, sequence, generation, utf8.encode(JSON.stringify(value)), ownerSource,
   );
   const view = ({state, verifiedAtMs, rejectionCode}) => ({state, verifiedAtMs, rejectionCode});

   // Rejecting an input's publication before observing its authority would
   // allow an earlier snapshot to remain usable in this or another scope.
   const observed = decide(null);
   const mark = observed.observedWatermark;
   if (!mark) return view(observed);
   assert(!workspace || mark.sequence >= workspace.sequence, 'stale_revision');
   const controlRows = [];
   if (!workspace || mark.sequence > workspace.sequence) {
    controlRows.push(await seal('sync_workspace', workspaceId, mark.sequence, {sequence: mark.sequence}, workspaceId));
   }
   const replace = projectionDamaged || !equal(mark, saved?.watermark ?? null);
   const barrier = {watermark: mark, receipt: null};
   const retired = replace ? await this.#syncProjectionKeys(id) : [];
   if (replace) controlRows.push(await seal('sync_state', id, mark.sequence, barrier));
   const removals = retired.map(key => key.slice(1));
   if (projectionDamaged) removals.push(['sync_projection', id]);
   if (controlRows.length) await this.#write(controlRows, removals);
   if (replace) {
    saved = barrier;
    projection = null;
   }
   for (const control of input.authority.sources) {
    if (control.status === 'active') {
     assert(!await this.#tombstone(control.source.sourceId), 'SYNC_SOURCE_REMOVED');
    }
   }
   if (inputError) throw inputError;

   let decision = decide(payload);
   if (decision.state === 'apply_required') {
    const {authorityWatermark: watermark, receipt, collections, excerpts, originals} = decision.plan;
    const validated = [];
    for (const original of originals.filter(item => item.availability === 'local')) {
     const bytes = staged.get(original.sourceId);
     if (!bytes) return {state: 'awaiting_original'};
     assert(bytes.byteLength === original.prepared.bytes && await digest(bytes) === original.prepared.sha256,
      'SYNC_ORIGINAL_MISMATCH');
     validated.push({id: await memberId(original.sourceId), bytes});
    }
    const rows = [];
    for (const item of validated) {
     rows.push(await this.#seal('sync_original', item.id, watermark.sequence,
      generation, item.bytes, id, contextImageMaxBytes));
    }
    const applied = {watermark, receipt};
    const snapshot = {collections, excerpts, originals};
    if (collections.length || excerpts.length || originals.length) {
     for (const control of input.authority.sources) {
      const source = control.source.sourceId;
      rows.push(await seal('sync_dependency', await memberId(source), watermark.sequence, {scopeId: id}, source));
     }
    }
    rows.push(await seal('sync_state', id, watermark.sequence, applied));
    rows.push(await seal('sync_projection', id, watermark.sequence, snapshot));
    const ready = decide(payload);
    if (ready.state !== 'apply_required' || !equal(ready.plan.receipt, receipt)) return view(ready);
    await this.#write(rows);
    saved = applied;
    projection = snapshot;
    decision = decide(payload);
   }

   if (decision.state !== 'current') return view(decision);
   let originalBytes;
   const original = projection.originals.find(item => item.sourceId === sourceId && item.availability === 'local');
   if (original) {
    const record = await this.#read('sync_original', await memberId(original.sourceId));
    assert(record?.sourceId === id && record.generation === generation &&
     record.rowRevision === saved.watermark.sequence, 'SYNC_STORE_BINDING_FAILED');
    assert(record.bytes.byteLength === original.prepared.bytes &&
     await digest(record.bytes) === original.prepared.sha256, 'SYNC_ORIGINAL_MISMATCH');
    originalBytes = record.bytes;
   }
   assert(!this.#closed, 'STORE_CLOSED');
   const final = decide(payload);
   return final.state === 'current' ? {...view(final), ...projection, originalBytes} : view(final);
  });
 }
 async generation(){return this.#lock(async()=>(await this.#meta()).generation);}
 async #available(){const m=await this.#meta();assert(!m.deleting,'ERASE_PENDING');return m;}
 async #assertGeneration(generation){const m=await this.#meta();assert(m.generation===generation,'STALE_WORK_GENERATION');assert(!m.deleting,'ERASE_PENDING');}
 async #tombstone(sourceId){return this.#json('tombstone',sourceId);}
 async tombstone(sourceId){return this.#lock(async()=>{await this.#available();return this.#tombstone(opaque(sourceId));});}
 async authority(sourceId,missingEpoch,nowMs){return this.#lock(async()=>{
  const {generation}=await this.#available();opaque(sourceId);revision(missingEpoch);revision(nowMs,true);
  const source=(await this.#sourceMetadata(sourceId,generation))?.source,tombstone=await this.#tombstone(sourceId);
  return {ownerId:this.#owner,sourceId,rowRevision:tombstone?.rowRevision??source?.rowRevision??0,contentRevision:tombstone?.contentRevision??source?.contentRevision??0,sourceEpoch:tombstone?.sourceEpoch??source?.sourceEpoch??missingEpoch,deleted:!!tombstone||(source?removed(source):false),observedAtMs:nowMs};
 });}
 async putOriginal({sourceId,handle,bytes}){bytes=ownedBytes(bytes);return this.#lock(async()=>{
  await this.#available();assert(!await this.#tombstone(sourceId),'SOURCE_REMOVED');
  opaque(sourceId);opaque(handle);assert(bytes instanceof Uint8Array&&bytes.length>0,'INVALID_ORIGINAL');
  const current=await this.#source(sourceId);assert(!current||!removed(current),'SOURCE_REMOVED');
  const old=await this.#read('original',handle);if(old){assert(old.sourceId===sourceId&&await digest(old.bytes)===await digest(bytes),'ORIGINAL_CONFLICT');return;}
  const m=await this.#meta(),row=await this.#seal('original',handle,1,m.generation,bytes,sourceId);
  await this.#write([row]);
 });}
 async stagedOriginal(handle){return this.#lock(async()=>{await this.#available();opaque(handle);const r=await this.#read('original',handle);assert(!r||!await this.#tombstone(r.sourceId),'SOURCE_REMOVED');return r?.bytes??null;});}
 async original(sourceId){return this.#lock(async()=>{
  await this.#available();assert(!await this.#tombstone(sourceId),'ORIGINAL_UNAVAILABLE');
  const source=await this.#source(sourceId);assert(source&&!removed(source)&&source.original?.availability==='local','ORIGINAL_UNAVAILABLE');
  return this.#originalBytes(source);
 });}
 async #originalBytes(source,generation){
  const row=await this.#read('original',source.original.handle);
  assert(row&&row.sourceId===source.id,'ORIGINAL_MISSING');
  assert(generation===undefined||row.generation===generation,'RECORD_BINDING_FAILED');
  assert(await digest(row.bytes)===source.original.sha256&&row.bytes.length===source.original.bytes,'ORIGINAL_INTEGRITY_FAILED');return row.bytes;
 }
 async #contextOriginal(contextId,generation){
  const row=await this.#read('context_manifest',contextId);
  if(!row)return null;
  assert(row.sourceId===contextId&&row.generation===generation&&row.rowRevision===1,'CONTEXT_BINDING_FAILED');
  return JSON.parse(decode.decode(row.bytes));
 }
 async contextOriginal(contextId){return this.#lock(async()=>{
  opaque(contextId);const {generation}=await this.#available();
  if(await this.#tombstone(contextId))return null;
  return this.#contextOriginal(contextId,generation);
 });}
 async #claimedContext(effect,contextId,generation){
  await this.#assertGeneration(generation);
  assert(!await this.#tombstone(contextId),'SOURCE_REMOVED');
  const saved=await this.#scoped('journal',contextId,contextId),claim=await this.#scoped('claim',opaque(effect.id),contextId);
  assert(saved?.state?.spec?.runId===contextId&&saved.state.spec.ownerId===this.#owner&&
   claim?.runId===contextId&&equal(claim.effect,effect)&&equal(saved.state.pending,effect),'UNCLAIMED_CONTEXT');
  return saved.state;
 }
 async #commitContextReceipt(effect,root,contextId,generation,rows,signalCheck){
  const event={type:'command_completed',effectId:effect.id,success:true,receiptId:root.handle};
  const outcome=await this.#outcomeRow({effectId:effect.id,effect,event},contextId,generation);
  if(outcome)rows.push(outcome);
  // The acquired originals and recorded success cross one durable boundary.
  signalCheck();if(rows.length)await this.#write(rows);
  return event;
 }
 async [storeContext](effect,contextId,generation,core,original,signalCheck){
  const {raw,root,receipt}=await this.#lock(async()=>{
   signalCheck();const state=await this.#claimedContext(effect,contextId,generation);
   const validation=core({schemaVersion:1,operation:'collection_withhold_view',state});
   assert(validation?.ok===true,'INVALID_CONTEXT_STATE');
   const raw=utf8.encode(effect.manifestJson),sha256=await digest(raw);
   assert(effect.manifestSha256===sha256&&effect.manifest.contextId===contextId&&effect.manifest.ownerId===this.#owner&&
    equal(JSON.parse(effect.manifestJson),effect.manifest),'CONTEXT_BINDING_FAILED');
   const root={sha256,bytes:raw.byteLength,availability:'local',handle:'context-'+sha256};
   const previous=await this.#contextOriginal(contextId,generation);
   if(previous){
    assert(equal(previous,root),'CONTEXT_ORIGINAL_CONFLICT');
    return {receipt:await this.#commitContextReceipt(effect,root,contextId,generation,[],signalCheck)};
   }
   return {raw,root};
  });
  if(receipt)return receipt;
  const files=[];
  for(const asset of [...effect.manifest.audio,...effect.manifest.images.map(image=>image.asset)]){
   signalCheck();files.push({asset,bytes:ownedBytes(await original(asset.handle))});
  }
  return this.#lock(async()=>{
   signalCheck();await this.#claimedContext(effect,contextId,generation);
   const committed=await this.#contextOriginal(contextId,generation);
   if(committed){
    assert(equal(committed,root),'CONTEXT_ORIGINAL_CONFLICT');
    return this.#commitContextReceipt(effect,root,contextId,generation,[],signalCheck);
   }
   assert(!await this.#sourceMetadata(contextId,generation),'CONTEXT_SOURCE_ALREADY_EXISTS');
   const rows=[],written=new Map();
   for(const {asset,bytes} of [...files,{asset:root,bytes:raw}]){
    const handle=opaque(asset.handle);
    assert(bytes instanceof Uint8Array&&bytes.byteLength===asset.bytes&&await digest(bytes)===asset.sha256,'CONTEXT_MEMBER_MISMATCH');
    if(written.has(handle)){assert(written.get(handle)===asset.sha256,'CONTEXT_ORIGINAL_CONFLICT');continue;}
    written.set(handle,asset.sha256);
    const existing=await this.#read('original',handle);
    if(existing)assert(existing.sourceId===contextId&&existing.generation===generation&&
     existing.bytes.length===asset.bytes&&await digest(existing.bytes)===asset.sha256,'CONTEXT_ORIGINAL_CONFLICT');
    // Core already admitted these images within the ContextSet's total cap.
    else rows.push(await this.#seal('original',handle,1,generation,bytes,contextId,
     asset.mimeType?.startsWith('image/')?contextImageMaxBytes:undefined));
   }
   rows.push(await this.#seal('context_manifest',contextId,1,generation,utf8.encode(canonical(root)),contextId));
   return this.#commitContextReceipt(effect,root,contextId,generation,rows,signalCheck);
  });
 }
 async [resolveOriginal](access,card,core){
  const {ownerId,generation:expectedGeneration}=structuredClone(access)??{};
  card=structuredClone(card);
  opaque(ownerId);revision(expectedGeneration);opaque(card?.sourceId);
  if(ownerId!==this.#owner)return {status:'denied'};
  return this.#lock(async()=>{
   const currentGeneration=await this.#searchReady();
   if(await this.#tombstone(card.sourceId))return {status:'denied'};
   if(expectedGeneration!==currentGeneration)return {status:'stale'};
   const source=await this.#source(card.sourceId,currentGeneration);
   if(!source)return {status:'denied'};
   const resolve=originalBytes=>{
    const response=core({schemaVersion:1,operation:'source_original_resolve',ownerId,
     expectedGeneration,currentGeneration,source,card},originalBytes);
    assert(response?.ok===true,response?.error?.code??'ORIGINAL_RESOLUTION_FAILED');
    return response.result;
   };
   const preflight=resolve();
   if(preflight.status==='photo_original_required'){
    const bytes=await this.#originalBytes(source,currentGeneration);
    const target=await photoTarget(bytes,preflight.pixelRange);
    assert(!this.#closed,'STORE_CLOSED');
    return target?{status:'local',target,bytes}:{status:'unverified_anchor'};
   }
   if(preflight.status==='video_original_required'){
    const bytes=await this.#originalBytes(source,currentGeneration);
    const target=await videoTarget(bytes,preflight.atMs);
    assert(!this.#closed,'STORE_CLOSED');
    return target?{status:'local',target,bytes}:{status:'unverified_anchor'};
   }
   if(preflight.status!=='verification_required')return preflight;
   if(source.kind==='capture'){
    const original=await this.#contextOriginal(source.id,currentGeneration);
    if(!original)return {status:'unverified_anchor'};
    assert(equal(original,source.original),'CONTEXT_BINDING_FAILED');
   }
   const bytes=await this.#originalBytes(source,currentGeneration);
   const resolved=resolve(bytes);
   if(resolved.status==='local'&&resolved.target.kind==='context_event')assert(!this.#closed,'STORE_CLOSED');
   if(resolved.status!=='context_member_required')return resolved;
   const member=await this.#read('original',resolved.handle),target=resolved.pendingTarget;
   assert(member?.sourceId===source.id&&member.generation===currentGeneration&&member.bytes.length===resolved.bytes&&
    await digest(member.bytes)===resolved.sha256,'CONTEXT_MEMBER_MISMATCH');
   if(target.kind==='context_audio'){
    const audio=core({schemaVersion:1,operation:'audio_gate',wav:[]},member.bytes);
    assert(audio?.ok===true&&audio.result.sampleCount===(target.endMs-target.startMs)*16,'CONTEXT_WAV_RANGE_MISMATCH');
    return {status:'local',target,bytes:member.bytes};
   }
   assert(target.kind==='context_screen','INVALID_CONTEXT_TARGET');
   let bitmap;
   try{bitmap=await createImageBitmap(new Blob([member.bytes],{type:resolved.mimeType}));}
   catch{throw Error('CONTEXT_IMAGE_DECODE_FAILED');}
   try{
    const pixelRange={x:0,y:0,width:bitmap.width,height:bitmap.height};
    assert(pixelRange.width>0&&pixelRange.height>0,'CONTEXT_IMAGE_DECODE_FAILED');
    return {status:'local',target:{...target,pixelRange},bytes:member.bytes};
   }finally{bitmap.close();}
  });
 }
 async #sourceMetadata(id,expectedGeneration){
  opaque(id);const row=await this.#read('source',id);if(!row)return null;
  const source=JSON.parse(decode.decode(row.bytes));
  assert(source.ownerId===this.#owner&&source.id===id,'FOREIGN_SOURCE');
  assert(row.sourceId===id&&row.rowRevision===source.rowRevision&&
         (expectedGeneration===undefined||row.generation===expectedGeneration),'RECORD_BINDING_FAILED');
  return {row,source};
 }
 async #source(id,expectedGeneration){
  const metadata=await this.#sourceMetadata(id,expectedGeneration);
  if(!metadata)return null;
  const {row,source}=metadata;
  for(const [kind,field] of [['interpretation','content'],['correction','correction']]){
   const layer=await this.#read(kind,id);
   // These envelopes are committed with the Source at the same revision.
   assert(!layer||(layer.sourceId===id&&layer.rowRevision===row.rowRevision&&layer.generation===row.generation),
          'RECORD_BINDING_FAILED');
   source[field]=layer?JSON.parse(decode.decode(layer.bytes)):null;
  }
  return source;
 }
 async source(id){return this.#lock(async()=>{await this.#available();const source=await this.#source(id);return source&&await this.#tombstone(id)&&!removed(source)?null:source;});}
 async #receipt(key,fingerprint,sourceId,targetId){
  const row=await this.#read('receipt',key);if(!row)return null;
  assert(row.sourceId===sourceId,'FOREIGN_RECEIPT');
  const r=JSON.parse(decode.decode(row.bytes));
  if(fingerprint)assert(r.fingerprint===fingerprint,'IDEMPOTENCY_CONFLICT');
  if(targetId)assert(r.attemptIds?.includes(targetId),'FOREIGN_RECEIPT_TARGET');
  return r.receipt;
 }
 async execute(effect,{generation,sourceId,originalBytes}={}){
  effect=structuredClone(effect);originalBytes=ownedBytes(originalBytes);
  return this.#lock(async()=>{
  opaque(effect.id);opaque(effect.idempotencyKey);
  const m=await this.#meta();revision(generation);await this.#assertGeneration(generation);
  const effectSource=effect.source?.id??effect.sourceId??sourceId;
  opaque(effectSource);assert(sourceId==null||sourceId===effectSource,'FOREIGN_SOURCE');sourceId=effectSource;
  if(effect.kind==='query_receipt'){
   const receipt=await this.#receipt(opaque(effect.targetKey),null,sourceId,opaque(effect.targetId));
   return receipt?{type:'receipt_found',effectId:effect.id,receipt}:{type:'receipt_absent',effectId:effect.id};
  }
  const {id:attemptId,...intent}=effect;
  const fingerprint=await digest(utf8.encode(canonical({sourceId,effect:intent})));
  const prior=await this.#receipt(effect.idempotencyKey,fingerprint,sourceId);
  if(prior){
   const saved=await this.#json('receipt',effect.idempotencyKey);
   if(!saved.attemptIds.includes(effect.id))await this.#write([await this.#seal('receipt',effect.idempotencyKey,1,generation,utf8.encode(JSON.stringify({...saved,attemptIds:[...saved.attemptIds,effect.id]})),sourceId)]);
   return {type:'receipt',effectId:effect.id,receipt:prior};
  }
  const receiptId='r:'+await digest(utf8.encode(effect.idempotencyKey));
  let receipt,rows=[],deletions=[],cacheRows=[];
  if(effect.kind==='stage_original'){
   assert(!await this.#tombstone(sourceId),'SOURCE_REMOVED');
   opaque(sourceId);const original=effect.original;opaque(original.handle);
   const existing=await this.#read('original',original.handle);
   const bytes=originalBytes??existing?.bytes;
   assert(bytes instanceof Uint8Array&&bytes.length===original.bytes&&await digest(bytes)===original.sha256,'ORIGINAL_INTEGRITY_FAILED');
   assert(!existing||existing.sourceId===sourceId,'FOREIGN_ORIGINAL');
   assert(!existing||existing.bytes.length===original.bytes&&await digest(existing.bytes)===original.sha256,'ORIGINAL_CONFLICT');
   const s=await this.#source(sourceId);assert(!s||!removed(s),'SOURCE_REMOVED');
   if(!existing)rows.push(await this.#seal('original',original.handle,1,generation,bytes,sourceId));
   receipt={kind:'original_staged',sha256:original.sha256,bytes:original.bytes,handle:original.handle,receiptId};
  }else if(effect.kind==='commit_source'){
   const s=effect.source;opaque(s.id);sourceId=s.id;
   assert(s.ownerId===this.#owner&&s.schemaVersion===1,'FOREIGN_SOURCE');
   for(const n of Object.values(version(s)))revision(n);
   for(const [json,object,hash] of [[effect.sourceJson,s,effect.sourceSha256],[effect.outboxJson,effect.outbox,effect.outboxSha256]]){
    assert(typeof json==='string'&&equal(JSON.parse(json),object)&&await digest(utf8.encode(json))===hash,'EXACT_UTF8_HASH_MISMATCH');
   }
   const removing=removed(s);
   if(removing)assert(tombstoneCommit(effect,sourceId),'INCOMPLETE_PURGE_SCOPE');
   // A deletion CAS needs the authenticated current stamp. A stale text
   // layer may block ordinary reads but cannot prevent its own erasure.
   const before=removing?(await this.#sourceMetadata(s.id,generation))?.source:await this.#source(s.id);
   assert(!await this.#tombstone(s.id),'SOURCE_REMOVED');
   assert(equal(version(before),effect.baseVersion),'SOURCE_CAS_CONFLICT');assert(!before||!removed(before),'SOURCE_REMOVED');
   assert(equal(effect.outbox.version,version(s))&&effect.outbox.sourceId===s.id,'OUTBOX_VERSION_CONFLICT');
   if(s.original?.availability==='local'){
    const original=await this.#read('original',s.original.handle);assert(original?.sourceId===s.id&&original.bytes.length===s.original.bytes&&await digest(original.bytes)===s.original.sha256,'ORIGINAL_MISSING');
   }
   const metadata={...s,content:null,correction:null};
   rows.push(await this.#seal('source',s.id,s.rowRevision,generation,utf8.encode(canonical(metadata)),s.id));
   for(const [kind,value] of [['interpretation',s.content],['correction',s.correction]]){
    if(value!=null)rows.push(await this.#seal(kind,s.id,s.rowRevision,generation,utf8.encode(canonical(value)),s.id));else deletions.push([kind,s.id]);
   }
   rows.push(await this.#seal('outbox',effect.idempotencyKey,s.rowRevision,generation,utf8.encode(effect.outboxJson),s.id));
   if(removed(s))rows.push(await this.#seal('tombstone',s.id,s.rowRevision,generation,utf8.encode(canonical({sourceId:s.id,...version(s),serverSequence:null})),s.id));
   receipt={kind:'source_committed',sourceSha256:effect.sourceSha256,outboxSha256:effect.outboxSha256,version:version(s),receiptId};
   // A removed source is the durable purge marker, committed with its outbox.
  }else if(effect.kind==='apply_index'){
   sourceId=opaque(effect.sourceId);
   const s=effect.removeOriginal?(await this.#sourceMetadata(sourceId,generation))?.source:await this.#source(sourceId);
   assert(s&&equal(version(s),effect.version),'STALE_PROJECTION');
   assert(equal(JSON.parse(effect.projectionJson),effect.projection)&&await digest(utf8.encode(effect.projectionJson))===effect.projectionSha256,'EXACT_UTF8_HASH_MISMATCH');
   if(removed(s)){
    assert(effect.removeOriginal&&equal(effect.purgeScopes,scopes),'INCOMPLETE_PURGE_SCOPE');
    await this.#purge(sourceId); // Failure leaves Source tombstone+outbox pending.
   }else{
    assert(!effect.removeOriginal,'INVALID_PURGE');
    rows.push(await this.#seal('projection_seed',sourceId,s.rowRevision,generation,utf8.encode(effect.projectionJson),sourceId));
    if(effect.projection.indexable)cacheRows.push(await this.#seal('projection',sourceId,s.rowRevision,generation,utf8.encode(effect.projectionJson),sourceId));
   }
   receipt={kind:'index_applied',projectionSha256:effect.projectionSha256,version:effect.version,receiptId,purgedScopes:effect.purgeScopes};
  }else throw Error('UNSUPPORTED_SOURCE_EFFECT');
  assert(sourceId,'SOURCE_ID_REQUIRED');
  rows.push(await this.#seal('receipt',effect.idempotencyKey,1,generation,utf8.encode(JSON.stringify({fingerprint,receipt,attemptIds:[effect.id]})),sourceId));
  // All asynchronous cryptography is complete before this atomic transaction.
  await this.#tx(['records','cache'],'readwrite',t=>{
   const cache=t.objectStore('cache');cache.delete(this.#recordKey('projection',sourceId));
   for(const [kind,id] of deletions)t.objectStore('records').delete(this.#recordKey(kind,id));
   for(const r of rows)t.objectStore('records').put(r,this.#recordKey(r.kind,r.id));
   for(const r of cacheRows)cache.put(r,this.#recordKey(r.kind,r.id));
   if(effect.kind==='apply_index'){
    const q=t.objectStore('records').openCursor();q.onsuccess=()=>{const c=q.result;if(c){if(c.value.ownerId===this.#owner&&c.value.kind==='outbox'&&c.value.sourceId===sourceId)c.delete();c.continue();}};
   }
  });
  return {type:'receipt',effectId:effect.id,receipt};
 });}
 async #purge(sourceId){
  // There is no notification/export publisher in this package. Such consumers
  // must store their sensitive payload in a scoped record and cancel handles
  // before acknowledging purge; external OS work belongs to the Shell.
  const controlJournals=new Map(),controlClaims=new Set(),controlOutcomes=new Set(),controlReceipts=new Set(),effects=new Map(),receipts=new Map();
  const keys=await this.#recordKeys([this.#owner,sourceId],SOURCE_INDEX);
  const linkedScopes=new Set();
  for(const [,kind,id] of keys)if(kind==='sync_dependency'){
   const dependency=await this.#boundRecord(kind,id,sourceId);
   linkedScopes.add(opaque(dependency.scopeId));
  }
  const linked=await Promise.all([...linkedScopes].map(scopeId=>this.#syncProjectionKeys(scopeId)));
  for(const [,kind,id] of keys)if(kind==='journal'){
   const saved=await this.#boundRecord(kind,id,sourceId);
   if(tombstoneJournal(saved,sourceId)){
    controlJournals.set(id,saved);
    for(const effect of journalEffects(saved)){
     effects.set(effect.id,effect);
     const receipt=await deletionReceipt(effect);
     if(receipt){const {id,...intent}=effect;receipts.set(effect.idempotencyKey,{receipt,fingerprint:await digest(utf8.encode(canonical({sourceId,effect:intent})))});}
    }
   }
  }
  for(const [,kind,id] of keys){
   if(!['claim','receipt','outcome'].includes(kind))continue;
   const saved=await this.#boundRecord(kind,id,sourceId);
   if(kind==='claim'&&controlJournals.has(saved.runId)&&journalEffects(controlJournals.get(saved.runId)).some(e=>equal(e,saved.effect)))controlClaims.add(id);
   if(kind==='receipt'){const expected=receipts.get(id);if(expected&&equal(saved.receipt,expected.receipt)&&saved.fingerprint===expected.fingerprint)controlReceipts.add(id);}
   if(kind==='outcome'&&controlOutcome(saved,effects,receipts))controlOutcomes.add(id);
  }
  await this.#tx(['records','cache'],'readwrite',t=>{
   const records=t.objectStore('records');
   for(const key of keys){
    const [,kind,id]=key;
    if(['source','tombstone','sentinel'].includes(kind))continue;
    if(kind==='journal'&&controlJournals.has(id)||kind==='claim'&&controlClaims.has(id)||
       kind==='receipt'&&controlReceipts.has(id)||kind==='outcome'&&controlOutcomes.has(id))continue;
    records.delete(key);
   }
   for(const key of linked.flat())records.delete(key);
   t.objectStore('cache').delete(this.#recordKey('projection',sourceId));
  });
 }
 #reclaimOrphans(){
  return this.#tx(['records'],'readwrite',t=>{
   const records=t.objectStore('records'),live=new Set(),originals=[];
   const q=records.index(SOURCE_INDEX).openKeyCursor(keyPrefix([this.#owner]));
   q.onsuccess=()=>{
    const cursor=q.result;
    if(!cursor){
     for(const {key,sourceId} of originals)if(!live.has(sourceId))records.delete(key);
     return;
    }
    const [,sourceId]=cursor.key,key=cursor.primaryKey;
    if(this.#ownsRecordKey(key)){
     const [,kind]=key;
     if(kind==='source'||kind==='journal')live.add(sourceId);
     if(kind==='original')originals.push({key,sourceId});
    }
    cursor.continue();
   };
  });
 }
 async pending(){return this.#lock(async()=>{
  await this.#available();
  const rows=(await this.#all('records')).filter(r=>r.kind==='outbox'),result=[];
  for(const r of rows){const p=await this.#unseal(r);result.push({id:r.id,sourceId:r.sourceId,generation:r.generation,outbox:JSON.parse(decode.decode(p.bytes))});}return result;
 });}
 async recover(authority){
  // Capture and validate every caller-owned value before the first await,
  // including waiting for the database lock. Hash and apply this same copy.
  const {schemaVersion,policyVersion,ownerId,confirmed,sequence,tombstones}=authority??{};
  assert(schemaVersion===1&&policyVersion===1&&ownerId===this.#owner&&confirmed===true&&Array.isArray(tombstones),'AUTHORITY_REQUIRED');
  revision(sequence,true);
  const normalized=tombstones.map(t=>({sourceId:opaque(t.sourceId),sourceEpoch:revision(t.sourceEpoch),rowRevision:Object.hasOwn(t,'rowRevision')?revision(t.rowRevision):1})).sort((a,b)=>a.sourceId<b.sourceId?-1:a.sourceId>b.sourceId?1:0);
  assert(new Set(normalized.map(t=>t.sourceId)).size===normalized.length,'DUPLICATE_TOMBSTONE');
  return this.#lock(async()=>{
  let m=await this.#meta();
  const snapshotDigest=await digest(utf8.encode(canonical({ownerId:this.#owner,sequence,tombstones:normalized,schemaVersion:1,policyVersion:1})));
  const checkRecovery=()=>{
   assert(sequence>=m.sequence&&sequence>=(m.recoverySequence??0),'STALE_AUTHORITY');
   if(sequence===m.recoverySequence&&m.recoveryDigest)assert(m.recoveryDigest===snapshotDigest,'AUTHORITY_SNAPSHOT_CONFLICT');
   if(sequence===m.sequence&&m.authorityDigest)assert(m.authorityDigest===snapshotDigest,'AUTHORITY_SNAPSHOT_CONFLICT');
  };
  checkRecovery();this.#recovering=true;
  if(m.deleting){await this.#erase();m=await this.#meta();checkRecovery();}
  await this.#putMeta({...m,ready:false,recoverySequence:sequence,recoveryDigest:snapshotDigest});
  for(const tombstone of normalized){
   opaque(tombstone.sourceId);revision(tombstone.sourceEpoch);
   const s=(await this.#sourceMetadata(tombstone.sourceId))?.source;
   assert(!s||tombstone.sourceEpoch>=s.sourceEpoch,'STALE_AUTHORITY_TOMBSTONE');
   const prior=await this.#tombstone(tombstone.sourceId);
   if(prior&&tombstone.sourceEpoch<prior.sourceEpoch){
    // Old full erase could advance a marker and clear its server sequence.
    // Replay only the already accepted snapshot and keep the stronger barrier.
    assert(!s&&prior.serverSequence===null&&sequence===m.sequence&&snapshotDigest===m.authorityDigest,'STALE_AUTHORITY_TOMBSTONE');
    continue;
   }
   const marker={sourceId:tombstone.sourceId,rowRevision:Math.max(s?.rowRevision??prior?.rowRevision??1,tombstone.rowRevision),contentRevision:s?.contentRevision??prior?.contentRevision??1,sourceEpoch:tombstone.sourceEpoch,serverSequence:sequence};
   const rows=[await this.#seal('tombstone',marker.sourceId,marker.rowRevision,m.generation,utf8.encode(canonical(marker)),marker.sourceId)];
   if(s){const dead={...s,status:'deleted',rowRevision:marker.rowRevision,sourceEpoch:marker.sourceEpoch,uploadStatus:'purging',original:null,content:null,correction:null,sourceDeclaredAt:null};rows.push(await this.#seal('source',s.id,marker.rowRevision,m.generation,utf8.encode(canonical(dead)),s.id));}
   await this.#write(rows,[['interpretation',marker.sourceId],['correction',marker.sourceId]]);
  }
  for(const [,,id] of await this.#recordKeys(keyPrefix([this.#owner,'tombstone']))){
   const marker=await this.#boundRecord('tombstone',id,id);
   assert(marker?.sourceId===id,'RECORD_BINDING_FAILED');
   await this.#purge(id);
  }
  const sources=await this.#recordKeys(keyPrefix([this.#owner,'source']));
  for(const [,,id] of sources){const s=await this.#source(id);if(removed(s))await this.#purge(s.id);}
  // Derived storage is disposable. Do not open stale results after a crash.
  await this.#tx(['cache'],'readwrite',t=>t.objectStore('cache').delete(keyPrefix([this.#owner])));
  const rebuilt=[];
  for(const [,,id] of sources){
   const source=await this.#source(id);if(removed(source)||source.status==='hidden')continue;
   const keys=await this.#recordKeys([this.#owner,source.id],SOURCE_INDEX);
   for(const [,kind,id] of keys){
    if(kind!=='outbox'&&kind!=='projection_seed')continue;
    const body=await this.#boundRecord(kind,id,source.id);
    const projection=kind==='outbox'?body.projection:body;
    if(equal(version(source),version(projection))&&projection.indexable){rebuilt.push(await this.#seal('projection',source.id,source.rowRevision,m.generation,utf8.encode(canonical(projection)),source.id));break;}
   }
  }
  if(rebuilt.length)await this.#write([],[],rebuilt);
  // Originals staged without a live Source or an encrypted journal may be
  // reclaimed after the caller explicitly reconciles crash state.
  await this.#reclaimOrphans();
  m=await this.#meta();await this.#putMeta({...m,sequence,authorityDigest:snapshotDigest,recoverySequence:0,recoveryDigest:null,ready:true});this.#recovering=false;
  return {ready:true,sequence,generation:m.generation};
 });}
 async #searchReady(){
  const meta=await this.#meta();
  assert(!this.#recovering&&meta.ready&&!meta.deleting,'SEARCH_NOT_READY');
  validKey(await this.#get('keys',[this.#owner,meta.activeKey]));
  return revision(meta.generation);
 }
 async #searchableSource(id,generation){
  if(await this.#tombstone(id))return null;
  const source=await this.#source(id,generation);
  return source&&!removed(source)&&source.status!=='hidden'?source:null;
 }
 async #currentProjection(source,generation){
  const row=await this.#get('cache',this.#recordKey('projection',source.id));
  if(!row||row.generation!==generation||row.rowRevision!==source.rowRevision)return null;
  assert(row.kind==='projection'&&row.id===source.id&&row.sourceId===source.id,'RECORD_BINDING_FAILED');
  const projection=JSON.parse(decode.decode((await this.#unseal(row)).bytes));
  assert(projection.sourceId===source.id,'RECORD_BINDING_FAILED');
  return projection.indexable===true&&equal(version(source),version(projection))?projection:null;
 }
 async projections(){return this.#lock(async()=>{
  const generation=await this.#searchReady();
  const keys=await this.#tx(['cache'],'readonly',(t,done)=>{
   const q=t.objectStore('cache').getAllKeys(keyPrefix([this.#owner,'projection']));
   q.onsuccess=()=>done(q.result.filter(key=>this.#ownsRecordKey(key)));
  });
  const result=[];
  for(const [,,id] of keys){
   const source=await this.#searchableSource(id,generation);
   if(!source)continue;
   const projection=await this.#currentProjection(source,generation);
   if(projection)result.push(projection);
  }
  return result;
 });}
 projectionIndex(){return new ProjectionIndex(this,(scope,evaluate)=>this.#lock(async()=>{
  const generation=await this.#searchReady();
  const sources=[],indexed=[];
  for(const id of scope){
   const source=await this.#searchableSource(id,generation);
   if(!source)continue;
   sources.push(source);
   if(await this.#currentProjection(source,generation))indexed.push({source,version:version(source)});
  }
  // WebCrypto awaits cannot share one active IndexedDB transaction. The
  // database's Web Lock serializes each scoped read and Core evaluation with writes.
  const response=evaluate(sources,indexed);
  return response?.ok===true?{...response,originalAccess:{ownerId:this.#owner,generation}}:response;
 }));}
 async #outcomeRow(input,sourceId,generation){
  const prior=await this.#scoped('outcome',input.effectId,sourceId);
  if(prior){assert(equal(prior,input),'OUTCOME_CONFLICT');return null;}
  return this.#seal('outcome',input.effectId,1,generation,utf8.encode(JSON.stringify(input)),sourceId);
 }
 journal(runId,sourceId,generation){opaque(runId);opaque(sourceId);revision(generation);return new SourceJournal(this,runId,sourceId,generation);}
 collectionJournal(contextId,generation){opaque(contextId);revision(generation);return new SourceJournal(this,contextId,contextId,generation,true);}
 async journalOperation(operation,runId,sourceId,generation,input,collection=false){input=structuredClone(input);return this.#lock(async()=>{
  opaque(runId);opaque(sourceId);const m=await this.#meta();
  await this.#assertGeneration(generation);
  const saved=await this.#scoped('journal',runId,sourceId);
  const bound=state=>state?.spec?.ownerId===this.#owner&&state.spec.runId===runId&&
   (collection?state.source===undefined&&runId===sourceId&&typeof state.spec.audioAllowed==='boolean':state.source?.id===sourceId);
  if(saved)assert(bound(saved.state),'FOREIGN_JOURNAL');
  const removal=operation==='commit'?input.result:saved;
  const s=tombstoneJournal(removal,sourceId)?(await this.#sourceMetadata(sourceId,generation))?.source:await this.#source(sourceId);
  const dead=!!await this.#tombstone(sourceId)||(s&&removed(s));
  if(dead&&saved)assert(tombstoneJournal(saved,sourceId),'SOURCE_REMOVED');
  if(operation==='load')return saved;
  if(operation==='commit'){
   const {expected,result}=input;revision(expected,true);
   assert(bound(result.state)&&result.state.revision===expected+1,'INVALID_JOURNAL_STATE');
   if(dead)assert(tombstoneJournal(result,sourceId),'SOURCE_REMOVED');
   if((saved?.state.revision??0)!==expected)return false;
   await this.#write([await this.#seal('journal',runId,result.state.revision,m.generation,utf8.encode(canonical(result)),sourceId)]);return true;
  }
  const {effectId}=input;opaque(effectId);assert(effectId.startsWith(runId+':'),'FOREIGN_EFFECT');
  if(operation==='claim'){
   revision(input.expected);
   if(saved?.state.revision!==input.expected||saved.state.pending?.id!==effectId)return false;
   if(await this.#scoped('claim',effectId,sourceId))return false;
   await this.#write([await this.#seal('claim',effectId,input.expected,m.generation,utf8.encode(canonical({runId,effect:saved.state.pending})),sourceId)]);return true;
  }
  if(operation==='recordOutcome'){
   assert(input.event.effectId===effectId&&input.effect.id===effectId,'FOREIGN_OUTCOME');
   const claimed=await this.#scoped('claim',effectId,sourceId);
   assert(saved&&claimed?.runId===runId&&equal(claimed.effect,input.effect),'UNCLAIMED_OR_DIFFERENT_EFFECT');
   if(dead)assert(saved&&tombstoneJournal(saved,sourceId),'SOURCE_REMOVED');
   const row=await this.#outcomeRow(input,sourceId,m.generation);
   if(row)await this.#write([row]);return;
  }
  if(operation==='loadOutcome'){
   const out=await this.#scoped('outcome',effectId,sourceId);
   if(!out)return null;
   assert(saved&&out.effect?.id===effectId&&out.event?.effectId===effectId,'FOREIGN_OUTCOME');
   return out.effect.kind===input.kind?out.event:null;
  }throw Error('UNSUPPORTED_JOURNAL_OPERATION');
 });}
 async rotateKey(){return this.#lock(async()=>{
  const m=await this.#available(),candidate=await newKey(),next=m.activeKey+1;revision(next);
  // Retain earlier versions while any envelope references them. Crash after
  // this atomic switch leaves old rows readable with their original keys.
  await this.#tx(['meta','keys'],'readwrite',t=>{t.objectStore('keys').add(candidate,[this.#owner,next]);t.objectStore('meta').put({...m,activeKey:next},this.#owner);});
  return next;
 });}
 async #erase(){
  let m=await this.#meta();this.#recovering=true;
  if(!m.deleting){revision(m.generation+1);m={...m,generation:m.generation+1,ready:false,deleting:true};await this.#putMeta(m);}
  const records=await this.#all('records');assert(!records.some(r=>r.kind==='notification'),'NOTIFICATION_CANCELLATION_REQUIRED');
  const rows=[];
  for(const sourceId of new Set(records.filter(r=>r.kind!=='sentinel').map(r=>r.sourceId))){
   if(await this.#tombstone(sourceId))continue;
   // Erase can purge unusable text layers using the authenticated Source stamp.
   const source=(await this.#sourceMetadata(sourceId))?.source;
   const marker={sourceId,rowRevision:revision((source?.rowRevision??0)+1),contentRevision:source?.contentRevision??1,sourceEpoch:revision((source?.sourceEpoch??0)+1),serverSequence:null};
   rows.push(await this.#seal('tombstone',sourceId,marker.rowRevision,m.generation,utf8.encode(canonical(marker)),sourceId));
  }
  await this.#tx(['meta','records','cache'],'readwrite',t=>{
   t.objectStore('meta').put({...m,ready:false,deleting:false},this.#owner);
   for(const name of ['records','cache']){const q=t.objectStore(name).openCursor();q.onsuccess=()=>{
    const c=q.result;
    if(c){if(c.value.ownerId===this.#owner&&c.value.kind!=='sentinel'&&(name!=='records'||c.value.kind!=='tombstone'))c.delete();c.continue();}
    else if(name==='records')for(const row of rows)t.objectStore('records').put(row,this.#recordKey(row.kind,row.id));
   };}
  });return {generation:m.generation};
 }
 async deleteAll(){return this.#lock(()=>this.#erase());}
}
