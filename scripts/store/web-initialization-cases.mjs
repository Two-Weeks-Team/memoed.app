// Actual IndexedDB/WebCrypto boundaries. All owners and bytes are synthetic.
const ownerId='owner-initialization-synthetic';
const encoder=new TextEncoder();
const countsEmpty=x=>Object.values(x).every(n=>n===0);
const check=(value,message)=>{if(!value)throw Error(message);};
const names=['meta','keys','records','cache','nonces'];
function bytesVisible(value){
 if(value instanceof ArrayBuffer)return [...new Uint8Array(value)];
 if(ArrayBuffer.isView(value))return [...new Uint8Array(value.buffer,value.byteOffset,value.byteLength)];
 if(Array.isArray(value))return value.map(bytesVisible);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,bytesVisible(item)]));
 return value;
}
async function raw(database,stores,mode,operation){
 const db=await new Promise((resolve,reject)=>{const q=indexedDB.open(database);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
 try{return await new Promise((resolve,reject)=>{let output;const tx=db.transaction(stores,mode);tx.oncomplete=()=>resolve(output);tx.onabort=()=>reject(tx.error??Error('RAW_TRANSACTION_ABORTED'));operation(tx,value=>output=value);});}finally{db.close();}
}
export async function snapshot(database,requestedOwner=ownerId){
 return raw(database,names,'readonly',(tx,done)=>{
  const rows={};let remaining=names.length;
  for(const name of names){
   const q=tx.objectStore(name).openCursor();rows[name]=[];
   q.onsuccess=()=>{const cursor=q.result;if(cursor){const key=cursor.key;if((name==='meta'?key:key[0])===requestedOwner){const value=cursor.value;rows[name].push(bytesVisible({key,value:name==='keys'?{nextNonce:value.nextNonce,extractable:value.key.extractable,algorithm:value.key.algorithm}:value}));}cursor.continue();}else if(--remaining===0)done(rows);};
  }
 });
}
const counts=rows=>Object.fromEntries(names.map(name=>[name,rows[name].length]));
async function remove(database){await new Promise((resolve,reject)=>{const q=indexedDB.deleteDatabase(database);q.onsuccess=resolve;q.onerror=()=>reject(q.error);q.onblocked=()=>reject(Error('INITIALIZATION_DATABASE_STILL_OPEN'));});}
async function rejected(operation){try{const value=await operation();value?.close();return {failed:false};}catch(error){return {failed:true,error:String(error)};}}
export async function initializationCases(){
 const {openProtectedStore}=await import('/adapters/web/store/protected-store.mjs');
 const results=[];
 async function test(name,body){try{results.push({name,passed:true,...await body()});}catch(error){results.push({name,passed:false,error:String(error),evidence:error.evidence});}}
 for(const fault of ['generate-key','encrypt','storage-throw','transaction-abort'])await test('new owner '+fault+' failure is unpublished and retryable',async()=>{
  const database='memoed-init-'+crypto.randomUUID(),generate=SubtleCrypto.prototype.generateKey,encrypt=SubtleCrypto.prototype.encrypt,add=IDBObjectStore.prototype.add,put=IDBObjectStore.prototype.put;let fired=false;
  const isSentinel=value=>value?.ownerId===ownerId&&value?.kind==='sentinel';
  try{
   if(fault==='generate-key')SubtleCrypto.prototype.generateKey=function(...args){if(!fired){fired=true;return Promise.reject(Error('INJECTED_INITIAL_KEY_FAILURE'));}return generate.apply(this,args);};
   if(fault==='encrypt')SubtleCrypto.prototype.encrypt=function(algorithm,...args){const identity=algorithm.additionalData?JSON.parse(new TextDecoder().decode(algorithm.additionalData)):null;if(!fired&&isSentinel(identity)){fired=true;return Promise.reject(Error('INJECTED_INITIAL_ENCRYPTION_FAILURE'));}return encrypt.call(this,algorithm,...args);};
   if(fault==='storage-throw'||fault==='transaction-abort')for(const [method,original] of [['add',add],['put',put]])IDBObjectStore.prototype[method]=function(value,...args){if(!fired&&this.name==='records'&&isSentinel(value)){fired=true;if(fault==='storage-throw')throw Error('INJECTED_INITIAL_STORAGE_FAILURE');const q=original.call(this,value,...args);this.transaction.abort();return q;}return original.call(this,value,...args);};
   const first=await rejected(()=>openProtectedStore({database,ownerId}));
   SubtleCrypto.prototype.generateKey=generate;SubtleCrypto.prototype.encrypt=encrypt;IDBObjectStore.prototype.add=add;IDBObjectStore.prototype.put=put;
   const afterFailure=counts(await snapshot(database)),reopens=[];
   for(let n=0;n<2;n++)reopens.push(await rejected(()=>openProtectedStore({database,ownerId})));
   const afterRetry=await snapshot(database),evidence={fired,first,afterFailure,reopens,afterRetry:counts(afterRetry)};
   try{check(fired&&first.failed,'fault did not reject first open');check(countsEmpty(afterFailure),'partial initialized identity escaped failed publication');check(reopens.every(x=>!x.failed),'fresh open remains unavailable');check(afterRetry.keys.length===1&&afterRetry.keys[0].value.nextNonce===1&&!afterRetry.keys[0].value.extractable,'retry key or nonce counter was reseeded');check(afterRetry.nonces.length===1&&afterRetry.records.length===1&&afterRetry.meta.length===1,'retry did not publish exact sentinel/nonce identity');}catch(error){error.evidence=evidence;throw error;}
   return evidence;
  }finally{SubtleCrypto.prototype.generateKey=generate;SubtleCrypto.prototype.encrypt=encrypt;IDBObjectStore.prototype.add=add;IDBObjectStore.prototype.put=put;await remove(database);}
 });
 for(const fault of ['missing-sentinel','corrupt-sentinel','missing-key','missing-nonce','missing-meta','nonce-only'])await test('established '+fault+' is rejected without reseed',async()=>{
  const database='memoed-established-'+crypto.randomUUID();let store;
  try{
   store=await openProtectedStore({database,ownerId});await store.putOriginal({sourceId:'source-init',handle:'original-init',bytes:encoder.encode('ESTABLISHED SYNTHETIC ORIGINAL')});store.close();store=null;
   await raw(database,names,'readwrite',tx=>{
    if(fault==='missing-sentinel')tx.objectStore('records').delete([ownerId,'sentinel','store']);
    if(fault==='corrupt-sentinel'){const records=tx.objectStore('records'),q=records.get([ownerId,'sentinel','store']);q.onsuccess=()=>{const row=q.result;row.envelope.ciphertext=new Uint8Array(row.envelope.ciphertext).map((b,i)=>i===0?b^1:b).buffer;records.put(row,[ownerId,'sentinel','store']);};}
    if(fault==='missing-key')tx.objectStore('keys').delete([ownerId,1]);
    if(fault==='missing-nonce'){const q=tx.objectStore('records').get([ownerId,'sentinel','store']);q.onsuccess=()=>tx.objectStore('nonces').delete([ownerId,1,[...q.result.envelope.nonce]]);}
    if(fault==='missing-meta')tx.objectStore('meta').delete(ownerId);
    if(fault==='nonce-only')for(const name of ['meta','keys','records','cache']){const q=tx.objectStore(name).openCursor();q.onsuccess=()=>{const cursor=q.result;if(cursor){if((name==='meta'?cursor.key:cursor.key[0])===ownerId)cursor.delete();cursor.continue();}};}
   });
   const before=await snapshot(database),attempts=[];for(let n=0;n<2;n++)attempts.push(await rejected(()=>openProtectedStore({database,ownerId})));
   const after=await snapshot(database),evidence={before:counts(before),after:counts(after),attempts,unchanged:JSON.stringify(before)===JSON.stringify(after)};
   try{check(attempts.every(x=>x.failed),'damaged established owner reopened');check(evidence.unchanged,'damaged owner state or original ciphertext changed');}catch(error){error.evidence=evidence;throw error;}
   return evidence;
  }finally{store?.close();await remove(database);}
 });
 await test('initializing a second owner preserves established owner ciphertext and nonce ledger',async()=>{
  const database='memoed-owner-init-'+crypto.randomUUID();let a,b;
  try{a=await openProtectedStore({database,ownerId});await a.putOriginal({sourceId:'source-init',handle:'original-init',bytes:encoder.encode('ESTABLISHED SYNTHETIC ORIGINAL')});const before=await snapshot(database);a.close();a=null;b=await openProtectedStore({database,ownerId:'owner-other-synthetic'});b.close();b=null;check(JSON.stringify(before)===JSON.stringify(await snapshot(database)),'second owner changed established owner');a=await openProtectedStore({database,ownerId});check(new TextDecoder().decode(await a.stagedOriginal('original-init'))==='ESTABLISHED SYNTHETIC ORIGINAL','second owner lost original');return {unchanged:true};}finally{a?.close();b?.close();await remove(database);}
 });
 await test('concurrent first opens serialize one identity and one sentinel nonce',async()=>{
  const database='memoed-concurrent-init-'+crypto.randomUUID(),encrypt=SubtleCrypto.prototype.encrypt,generate=SubtleCrypto.prototype.generateKey;let a,b,release,entered,keyCreations=0,paused=false;
  const reached=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>release=resolve);
  try{
   SubtleCrypto.prototype.generateKey=function(...args){keyCreations++;return generate.apply(this,args);};
   SubtleCrypto.prototype.encrypt=async function(algorithm,...args){const identity=algorithm.additionalData?JSON.parse(new TextDecoder().decode(algorithm.additionalData)):null;if(!paused&&identity?.kind==='sentinel'&&identity.ownerId===ownerId){paused=true;entered();await barrier;}return encrypt.call(this,algorithm,...args);};
   const first=openProtectedStore({database,ownerId});await Promise.race([reached,new Promise((_,reject)=>setTimeout(()=>reject(Error('INITIALIZATION_BARRIER_NOT_REACHED')),5000))]);let secondFinished=false;const second=openProtectedStore({database,ownerId}).then(store=>{secondFinished=true;return store;});
   await new Promise(resolve=>setTimeout(resolve,20));const secondWaited=!secondFinished;release();[a,b]=await Promise.all([first,second]);
   const rows=await snapshot(database);check(secondWaited,'second initializer bypassed the database owner lock');check(keyCreations===1&&rows.keys[0].value.nextNonce===1&&rows.nonces.length===1&&rows.records.length===1,'concurrent initialization published duplicate key or sentinel nonce');return {secondWaited,keyCreations,counts:counts(rows)};
  }finally{release?.();SubtleCrypto.prototype.encrypt=encrypt;SubtleCrypto.prototype.generateKey=generate;a?.close();b?.close();await remove(database);}
 });
 return {passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length,cases:results};
}

// A persistent browser process is closed while initialization is deliberately
// pending; the driver starts a fresh process with the same owned profile/origin.
// This is process interruption, not SIGKILL or physical power-loss evidence.
export async function startInitializationInterruption(stage){
 const {openProtectedStore}=await import('/adapters/web/store/protected-store.mjs');const database='memoed-init-process-'+stage;
 globalThis.initializationBoundary={ready:false,stage};
 if(stage==='before-encryption'){
  const original=SubtleCrypto.prototype.encrypt;
  SubtleCrypto.prototype.encrypt=function(algorithm,...args){const identity=algorithm.additionalData?JSON.parse(new TextDecoder().decode(algorithm.additionalData)):null;if(identity?.kind==='sentinel'&&identity.ownerId===ownerId){globalThis.initializationBoundary.ready=true;return new Promise(()=>{});}return original.call(this,algorithm,...args);};
 }else if(stage==='during-publication'){
  for(const method of ['add','put']){const original=IDBObjectStore.prototype[method];IDBObjectStore.prototype[method]=function(value,...args){const request=original.call(this,value,...args);if(this.name==='records'&&value?.kind==='sentinel'&&value.ownerId===ownerId){const tx=this.transaction;request.addEventListener('success',()=>{globalThis.initializationBoundary.ready=true;const keepPending=()=>{const q=tx.objectStore('records').count();q.onsuccess=keepPending;};keepPending();});}return request;};}
 }else throw Error('UNKNOWN_INITIALIZATION_BOUNDARY');
 void openProtectedStore({database,ownerId}).then(store=>{globalThis.initializationBoundary.error='unexpected completed initialization';store.close();},error=>{globalThis.initializationBoundary.error=String(error);});
 return {database,stage};
}
export async function finishInitializationInterruption(stage){
 const {openProtectedStore}=await import('/adapters/web/store/protected-store.mjs');const database='memoed-init-process-'+stage;let store;
 try{
  const before=counts(await snapshot(database));let error;
  try{store=await openProtectedStore({database,ownerId});}catch(e){error=String(e);}
  const after=counts(await snapshot(database));
  const complete=before.meta===1&&before.keys===1&&before.records===1&&before.cache===0&&before.nonces===1;
  return {stage,passed:(countsEmpty(before)||(stage==='during-publication'&&complete))&&!!store,before,after,error,scope:'normal persistent browser shutdown at pending initialization; fresh browser process reopen; transaction may atomically commit or abort'};
 }finally{store?.close();await remove(database);}
}
