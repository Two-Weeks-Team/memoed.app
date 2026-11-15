/** Origin-local encrypted journal for the shared runtime pump.
 * Browser profile/origin protection is not Firebase authentication or a server
 * transaction. A trusted Shell supplies the current authenticated owner/run.
 * Request success is NOT commit: all mutations await transaction completion.
 * Crypto awaits occur before transactions, never inside active IDB callbacks.
 */
export async function openMemoedJournal({database='memoed-runtime-v1',ownerId,runId}) {
 const valid=value=>typeof value==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(value);
 if(!valid(ownerId)||!valid(runId)||typeof database!=='string'||!database||database.length>128)throw new TypeError('INVALID_JOURNAL_IDENTITY');
 if(!globalThis.indexedDB||!globalThis.crypto?.subtle)throw new Error('PROTECTED_STORAGE_UNAVAILABLE');
 const db=await new Promise((resolve,reject)=>{
  const request=indexedDB.open(database,1);let blocked=false;
  request.onupgradeneeded=()=>{
   const d=request.result;
   d.createObjectStore('keys');d.createObjectStore('runs');d.createObjectStore('claims');
   d.createObjectStore('outcomes',{autoIncrement:true}).createIndex('ownerRun',['ownerId','runId']);
  };
  request.onsuccess=()=>{if(blocked)request.result.close();else resolve(request.result);};request.onerror=()=>reject(request.error);
  request.onblocked=()=>{blocked=true;reject(new Error('JOURNAL_UPGRADE_BLOCKED'));};
 });
 db.onversionchange=()=>db.close();
 let closed=false;
 function transaction(stores,mode,operation) {
  if(closed)return Promise.reject(new Error('JOURNAL_CLOSED'));
  return new Promise((resolve,reject)=>{
   let output;
   const tx=db.transaction(stores,mode,mode==='readwrite'?{durability:'strict'}:undefined);
   tx.oncomplete=()=>resolve(output);tx.onabort=()=>reject(tx.error??new Error('JOURNAL_ABORTED'));
   tx.onerror=()=>{}; // onabort is authoritative; never report a request as committed.
   try{operation(tx,value=>{output=value;});}catch(error){tx.abort();reject(error);}
  });
 }
 const get=(store,id)=>transaction([store],'readonly',(tx,done)=>{const r=tx.objectStore(store).get(id);r.onsuccess=()=>done(r.result);});
 try{
  // Generate outside a transaction. The key insert resolves concurrent openers
  // atomically; the winning nonextractable key is read back after commit.
  if(!await get('keys',ownerId)){
   const candidate=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
   await transaction(['keys'],'readwrite',(tx)=>{
    const store=tx.objectStore('keys'),read=store.get(ownerId);
    read.onsuccess=()=>{if(!read.result)store.add(candidate,ownerId);};
   });
  }
  const key=await get('keys',ownerId);
  if(!key||key.extractable||key.algorithm?.name!=='AES-GCM'||key.algorithm?.length!==256)throw new Error('INVALID_JOURNAL_KEY');
  const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
  const aad=(kind,id)=>encoder.encode(JSON.stringify([1,kind,ownerId,runId,id]));
  async function seal(value,kind,id){
   const nonce=crypto.getRandomValues(new Uint8Array(12));
   const plaintext=encoder.encode(JSON.stringify(value));
   if(plaintext.byteLength>8*1024*1024)throw new Error('JOURNAL_RECORD_TOO_LARGE');
   return {nonce,ciphertext:await crypto.subtle.encrypt({name:'AES-GCM',iv:nonce,additionalData:aad(kind,id)},key,plaintext)};
  }
  async function unseal(envelope,kind,id){
   const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:envelope.nonce,additionalData:aad(kind,id)},key,envelope.ciphertext);
   return JSON.parse(decoder.decode(plain));
  }
  const runKey=[ownerId,runId];
  // Core engines use opaque namespaced IDs (numeric workflow IDs and typed
  // transfer IDs). claim still matches the durable pending ID and revision.
  function effectID(id){if(typeof id!=='string'||id.length<=runId.length+1||!id.startsWith(runId+':')||!/^[A-Za-z0-9._:-]{1,256}$/.test(id))throw new Error('FOREIGN_EFFECT');}
  function outcomeMatches(effect,event){
   if(effect?.kind==='query_original_copy'&&event?.type==='original_copy_prepared'){
    effectID(effect.targetEffectId);
    return event.effectId===effect.targetEffectId;
   }
   return event?.effectId===effect?.id;
  }
  return {
   async commit(expected,result){
    if(!Number.isSafeInteger(expected)||expected<0||result?.state?.spec?.ownerId!==ownerId||result.state.spec.runId!==runId||!Number.isSafeInteger(result.state.revision)||result.state.revision!==expected+1)throw new Error('INVALID_JOURNAL_STATE');
    const revision=result.state.revision,envelope=await seal(result,'run',revision);
    return transaction(['runs'],'readwrite',(tx,done)=>{
     const store=tx.objectStore('runs'),read=store.get(runKey);
     read.onsuccess=()=>{
      if((read.result?.revision??0)!==expected){done(false);return;}
      store.put({revision,envelope},runKey);done(true);
     };
    });
   },
   async load(id){
    if(id!==runId)throw new Error('FOREIGN_RUN');
    const row=await get('runs',runKey);if(!row)return null;
    const result=await unseal(row.envelope,'run',row.revision);
    if(result?.state?.spec?.ownerId!==ownerId||result.state.spec.runId!==runId||result.state.revision!==row.revision)throw new Error('INVALID_JOURNAL_STATE');
    return result;
   },
   async claim(id,expected){
    effectID(id);
    if(!Number.isSafeInteger(expected)||expected<1)throw new Error('INVALID_CLAIM_REVISION');
    const row=await get('runs',runKey);if(!row||row.revision!==expected)return false;
    const saved=await unseal(row.envelope,'run',row.revision);
    if(saved?.state?.revision!==expected||saved.state.spec?.ownerId!==ownerId||saved.state.spec.runId!==runId||saved.state.pending?.id!==id)return false;
    // Crypto completes before opening the transaction. The run revision is
    // rechecked atomically with claim insertion, so a cancelled outbox cannot
    // be claimed after the cancellation's state CAS has committed.
    return transaction(['runs','claims'],'readwrite',(tx,done)=>{
     const read=tx.objectStore('runs').get(runKey);
     read.onsuccess=()=>{
      if(read.result?.revision!==expected){done(false);return;}
      const r=tx.objectStore('claims').add(true,[ownerId,runId,id]);
      r.onsuccess=()=>done(true);
      r.onerror=event=>{if(r.error?.name==='ConstraintError'){event.preventDefault();event.stopPropagation();done(false);}};
     };
    });
   },
   async recordOutcome(effect,event){
    effectID(effect?.id);if(!outcomeMatches(effect,event))throw new Error('FOREIGN_OUTCOME');
    const envelope=await seal({effect,event},'outcome',effect.id);
    await transaction(['outcomes'],'readwrite',tx=>{tx.objectStore('outcomes').add({ownerId,runId,effectId:effect.id,envelope});});
   },
   async outcomes(){
    const rows=await transaction(['outcomes'],'readonly',(tx,done)=>{const r=tx.objectStore('outcomes').index('ownerRun').getAll(runKey);r.onsuccess=()=>done(r.result);});
    return Promise.all(rows.map(row=>unseal(row.envelope,'outcome',row.effectId)));
   },
   async loadOutcome(id,kind){
    effectID(id);
    const rows=await transaction(['outcomes'],'readonly',(tx,done)=>{const r=tx.objectStore('outcomes').index('ownerRun').getAll(runKey);r.onsuccess=()=>done(r.result);});
    for(const row of rows.reverse()){
     if(row.effectId!==id)continue;
     const saved=await unseal(row.envelope,'outcome',id);
     if(saved.effect?.id===id&&saved.effect.kind===kind&&outcomeMatches(saved.effect,saved.event)&&!Object.hasOwn(saved.event,'admission'))return saved.event;
    }
    return null;
   },
   close(){closed=true;db.close();}
  };
 }catch(error){db.close();throw error;}
}
