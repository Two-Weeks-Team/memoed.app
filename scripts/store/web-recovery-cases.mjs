const stores=['meta','keys','records','cache','nonces'];
const check=(condition,message)=>{if(!condition)throw Error(message);};
const request=q=>new Promise((resolve,reject)=>{q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});

async function copyVersionOne(sourceName,targetName){
 const source=await request(indexedDB.open(sourceName));
 let snapshots;
 try{
  const tx=source.transaction(stores,'readonly');
  snapshots=await Promise.all(stores.map(async name=>{
   const rows=tx.objectStore(name);
   const [keys,values]=await Promise.all([request(rows.getAllKeys()),request(rows.getAll())]);
   return {name,keys,values};
  }));
 }finally{source.close();}
 const opening=indexedDB.open(targetName,1);
 opening.onupgradeneeded=()=>{
  for(const {name,keys,values} of snapshots){
   const rows=opening.result.createObjectStore(name);
   keys.forEach((key,i)=>rows.add(values[i],key));
  }
 };
 (await request(opening)).close();
}

async function applyScenario(store,vectors,index,originalBytes){
 const scenario=vectors.scenarios[index],sourceId=scenario.begin.state.source.id;
 for(const step of scenario.steps)await store.execute(step.prepared.effect,{sourceId,generation:1,originalBytes});
}

async function writeRecords(database,write){
 const db=await request(indexedDB.open(database));
 try{
  await new Promise((resolve,reject)=>{
   const tx=db.transaction('records','readwrite');
   tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
   write(tx.objectStore('records'));
  });
 }finally{db.close();}
}

export async function originalBytesDuring(recover){
 let bytes=0;
 const seen=new WeakSet(),restore=[];
 const isRecords=source=>(source.objectStore??source).name==='records';
 const measure=row=>{
  if(row?.kind==='original'&&!seen.has(row)){seen.add(row);bytes+=row.envelope.ciphertext.byteLength;}
 };
 try{
  for(const prototype of [IDBObjectStore.prototype,IDBIndex.prototype]){
   for(const method of ['get','getAll','getAllRecords']){
    const original=prototype[method];
    if(!original)continue;
    prototype[method]=function(...args){
     const q=original.apply(this,args);
     if(isRecords(this))q.addEventListener('success',()=>{
      for(const row of method==='get'?[q.result]:q.result)measure(method==='getAllRecords'?row.value:row);
     });
     return q;
    };
    restore.push(()=>{prototype[method]=original;});
   }
  }
  const prototype=IDBCursorWithValue.prototype;
  const value=Object.getOwnPropertyDescriptor(prototype,'value');
  Object.defineProperty(prototype,'value',{...value,get(){
   const row=value.get.call(this);
   if(isRecords(this.source))measure(row);
   return row;
  }});
  restore.push(()=>Object.defineProperty(prototype,'value',value));
  await recover();
  return bytes;
 }finally{for(const undo of restore.reverse())undo();}
}

export async function recoveryScopesOriginals(openProtectedStore,vectors){
 const seed='memoed-recovery-seed-'+crypto.randomUUID(),database='memoed-recovery-v1-'+crypto.randomUUID();
 const ownerId='owner-synthetic',peerId='owner-synthetic-peer';
 const encoder=new TextEncoder(),decoder=new TextDecoder(),bytes=encoder.encode(vectors.originalText);
 let store,peer;
 const authority={schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:1,tombstones:[{sourceId:'source-delete',sourceEpoch:4,rowRevision:2}]};
 try{
  store=await openProtectedStore({database:seed,ownerId});
  peer=await openProtectedStore({database:seed,ownerId:peerId});
  for(const index of [0,5])await applyScenario(store,vectors,index,bytes);
  await peer.putOriginal({sourceId:'source-delete',handle:'original-delete',bytes:encoder.encode('Peer original')});
  await store.putOriginal({sourceId:'c6-orphan',handle:'c6-orphan-original',bytes});
  const sourceId='c6-staged',runId='c6-staged-run';
  await store.putOriginal({sourceId,handle:'c6-staged-original',bytes});
  check(await store.journal(runId,sourceId,1).commit(0,{state:{revision:1,source:{id:sourceId},spec:{ownerId,runId}}}),'staged journal fixture');
  store.close();peer.close();
  await copyVersionOne(seed,database);
  store=await openProtectedStore({database,ownerId});
  peer=await openProtectedStore({database,ownerId:peerId});
  const materialized=await originalBytesDuring(()=>store.recover(authority));
  check(decoder.decode(await store.original('source-synthetic'))===vectors.originalText,'live original lost in v1 recovery');
  check(decoder.decode(await peer.stagedOriginal('original-delete'))==='Peer original','other owner original changed in recovery');
  check(await store.stagedOriginal('original-delete')===null,'server purge left original');
  check(await store.stagedOriginal('c6-orphan-original')===null,'orphan original escaped reclamation');
  check(decoder.decode(await store.stagedOriginal('c6-staged-original'))===vectors.originalText,'journal-backed original lost');
  check((await store.tombstone('source-delete')).sourceEpoch===4,'server tombstone changed');
  check((await store.projections()).map(row=>row.sourceId).join(',')==='source-synthetic','projection not rebuilt or deleted projection returned');
  check(materialized===0,`C6 recovery materialized ${materialized} bytes of original ciphertext`);
 }finally{
  store?.close();peer?.close();
  for(const name of [seed,database])await request(indexedDB.deleteDatabase(name));
 }
}

export async function recoveryRejectsMisboundTombstone(openProtectedStore,vectors){
 const seed='memoed-binding-seed-'+crypto.randomUUID(),database='memoed-binding-v1-'+crypto.randomUUID();
 const ownerId='owner-synthetic',peerId='owner-synthetic-peer',sourceId='source-synthetic';
 const key=[ownerId,'tombstone',sourceId],bytes=new TextEncoder().encode(vectors.originalText);
 const authority={schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:1,tombstones:[]};
 let store,peer;
 try{
  store=await openProtectedStore({database:seed,ownerId});
  await applyScenario(store,vectors,0,bytes);
  peer=await openProtectedStore({database:seed,ownerId:peerId});
  await peer.recover({...authority,ownerId:peerId,tombstones:[{sourceId,sourceEpoch:4}]});
  store.close();peer.close();
  await copyVersionOne(seed,database);
  await writeRecords(database,records=>{
   const foreign=records.get([peerId,'tombstone',sourceId]);
   foreign.onsuccess=()=>records.put(foreign.result,key);
  });
  store=await openProtectedStore({database,ownerId});
  let recoveryError,searchError;
  try{await store.recover(authority);}catch(error){recoveryError=error.message;}
  try{await store.projections();}catch(error){searchError=error.message;}
  await writeRecords(database,records=>records.delete(key));
  const original=await store.original(sourceId);
  check(new TextDecoder().decode(original)===vectors.originalText,'misbound tombstone changed original');
  check(recoveryError==='FOREIGN_RECORD','recovery accepted a foreign tombstone');
  check(searchError==='SEARCH_NOT_READY','search opened after misbound tombstone');
  await store.recover(authority);
  check((await store.projections()).map(row=>row.sourceId).join(',')===sourceId,'valid retry lost the active projection');
 }finally{
  store?.close();peer?.close();
  for(const name of [seed,database])await request(indexedDB.deleteDatabase(name));
 }
}
