/** Origin-local encrypted journal for the shared runtime pump.
 * Browser profile/origin protection is not Firebase authentication or a server
 * transaction. A trusted Shell supplies the current authenticated owner/run.
 * Request success is NOT commit: all mutations await transaction completion.
 * Crypto awaits occur before transactions, never inside active IDB callbacks.
 * Requester continuity (A3): the first commit of a run carrying
 * `spec.requestKey` binds that key to the run atomically. A later run with
 * the same key cannot commit, so it never opens a fresh Goal budget; the
 * requester finds the bound run with requestRun(key), restores it and sends
 * Core `request_redelivered`, which accepts only the identical request.
 * Claim liveness: a claimant holds a Web Lock named for the effect from
 * before its claim until it records the outcome (or closes the journal). The
 * browser releases the lock when the document, worker or process ends, which
 * is exactly an interrupted claim. Only then may another journal answer that
 * pending SDK effect with UNKNOWN, once and durably; it is never re-run. While
 * the lock is held the effect stays pending in every other document. Without
 * navigator.locks liveness is unknowable: no claim is closed as UNKNOWN and
 * the effect stays pending until Core expires its permit.
 */
export async function openMemoedJournal({database='memoed-runtime-v1',ownerId,runId}) {
 const valid=value=>typeof value==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(value);
 if(!valid(ownerId)||!valid(runId)||typeof database!=='string'||!database||database.length>128)throw new TypeError('INVALID_JOURNAL_IDENTITY');
 if(!globalThis.indexedDB||!globalThis.crypto?.subtle)throw new Error('PROTECTED_STORAGE_UNAVAILABLE');
 const db=await new Promise((resolve,reject)=>{
  const request=indexedDB.open(database,2);let blocked=false;
  request.onupgradeneeded=event=>{
   const d=request.result;
   if(event.oldVersion<1){
    d.createObjectStore('keys');d.createObjectStore('runs');d.createObjectStore('claims');
    d.createObjectStore('outcomes',{autoIncrement:true}).createIndex('ownerRun',['ownerId','runId']);
   }
   if(event.oldVersion<2)d.createObjectStore('requests');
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
  // The key-to-run binding is read by journals of other runs, so its AAD
  // names the owner and key, not this journal's run.
  const requestAad=key=>encoder.encode(JSON.stringify([1,'request',ownerId,key]));
  const ownClaims=new Set(),held=new Map(),locks=globalThis.navigator?.locks??null;
  const lockName=id=>'memoed-claim:'+JSON.stringify([database,ownerId,runId,id]);
  /** Hold the claim lock if no one holds it; resolves to its release, or null. */
  function tryLock(id){
   if(!locks)return Promise.resolve(null);
   return new Promise((resolve,reject)=>{
    locks.request(lockName(id),{ifAvailable:true},lock=>{
     if(!lock){resolve(null);return undefined;}
     return new Promise(release=>resolve(release));
    }).catch(reject);
   });
  }
  function releaseClaim(id){const release=held.get(id);held.delete(id);release?.();}
  // A claim without outcome is UNKNOWN for these effects (inference contract).
  const unknownOutcome={
   invoke_sdk:id=>({type:'sdk_failed',effectId:id,error:'unknown',noDispatchVerified:false}),
   measure_input:id=>({type:'input_measurement_failed',effectId:id,error:'unknown'})
  };
  // Core engines use opaque namespaced IDs (numeric workflow IDs and typed
  // transfer IDs). claim still matches the durable pending ID and revision.
  function effectID(id){if(typeof id!=='string'||id.length<=runId.length+1||!id.startsWith(runId+':')||!/^[A-Za-z0-9._:-]{1,256}$/.test(id))throw new Error('FOREIGN_EFFECT');}
  async function recordedOutcome(id,kind){
   const rows=await transaction(['outcomes'],'readonly',(tx,done)=>{const r=tx.objectStore('outcomes').index('ownerRun').getAll(runKey);r.onsuccess=()=>done(r.result);});
   for(const row of rows.reverse()){
    if(row.effectId!==id)continue;
    const saved=await unseal(row.envelope,'outcome',id);
    if(saved.effect?.id===id&&saved.effect.kind===kind&&outcomeMatches(saved.effect,saved.event)&&!Object.hasOwn(saved.event,'admission'))return {event:saved.event,any:true};
   }
   return {event:null,any:rows.some(row=>row.effectId===id)};
  }
  async function sealRequest(requestKey){
   const nonce=crypto.getRandomValues(new Uint8Array(12));
   return {nonce,ciphertext:await crypto.subtle.encrypt({name:'AES-GCM',iv:nonce,additionalData:requestAad(requestKey)},key,encoder.encode(JSON.stringify({runId})))};
  }
  /** The current pending SDK effect, claimed by a journal whose claim lock is
   * released (its document or process ended) without any recorded outcome, is
   * UNKNOWN: never re-executed. The UNKNOWN outcome is recorded, under the
   * claim lock and only if no outcome exists, before it is returned. */
  async function strandedOutcome(id,kind){
   if(!locks||!Object.hasOwn(unknownOutcome,kind)||ownClaims.has(id))return null;
   // A held lock is a live claimant: it neither runs here nor becomes UNKNOWN.
   const release=await tryLock(id);if(!release)return null;
   try{return await closeInterrupted(id,kind);}finally{release();}
  }
  async function closeInterrupted(id,kind){
   const row=await get('runs',runKey);if(!row)return null;
   const saved=await unseal(row.envelope,'run',row.revision);
   if(saved?.state?.revision!==row.revision||saved.state.pending?.id!==id||saved.state.pending.kind!==kind)return null;
   const effect=saved.state.pending,event=unknownOutcome[kind](id),envelope=await seal({effect,event},'outcome',id);
   const recorded=await transaction(['runs','claims','outcomes'],'readwrite',(tx,done)=>{
    const run=tx.objectStore('runs').get(runKey);
    run.onsuccess=()=>{
     if(run.result?.revision!==row.revision){done(false);return;}
     const claim=tx.objectStore('claims').get([ownerId,runId,id]);
     claim.onsuccess=()=>{
      if(!claim.result){done(false);return;}
      const outcomes=tx.objectStore('outcomes'),all=outcomes.index('ownerRun').getAll(runKey);
      all.onsuccess=()=>{
       if(all.result.some(r=>r.effectId===id)){done(false);return;}
       outcomes.add({ownerId,runId,effectId:id,envelope});done(true);
      };
     };
    };
   });
   return recorded?event:null;
  }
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
    const requestKey=result.state.spec.requestKey;
    if(requestKey!==undefined&&!valid(requestKey))throw new Error('INVALID_JOURNAL_STATE');
    const revision=result.state.revision,envelope=await seal(result,'run',revision);
    const binding=expected===0&&requestKey!==undefined?{runId,envelope:await sealRequest(requestKey)}:null;
    return transaction(['runs','requests'],'readwrite',(tx,done)=>{
     const store=tx.objectStore('runs'),read=store.get(runKey);
     read.onsuccess=()=>{
      if((read.result?.revision??0)!==expected){done(false);return;}
      if(!binding){store.put({revision,envelope},runKey);done(true);return;}
      // The key, its run and the run's first state commit together: a second
      // run for the same Goal cannot open a fresh budget.
      const requests=tx.objectStore('requests'),bound=requests.get([ownerId,requestKey]);
      bound.onsuccess=()=>{
       if(bound.result&&bound.result.runId!==runId){done(false);return;}
       if(!bound.result)requests.add(binding,[ownerId,requestKey]);
       store.put({revision,envelope},runKey);done(true);
      };
     };
    });
   },
   /** The run bound to this owner's requester key, or null. */
   async requestRun(requestKey){
    if(!valid(requestKey))throw new TypeError('INVALID_REQUEST_KEY');
    const row=await get('requests',[ownerId,requestKey]);if(!row)return null;
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:row.envelope.nonce,additionalData:requestAad(requestKey)},key,row.envelope.ciphertext);
    const bound=JSON.parse(decoder.decode(plain));
    if(bound?.runId!==row.runId||!valid(bound.runId))throw new Error('INVALID_REQUEST_BINDING');
    return bound.runId;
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
    // The liveness lock is taken before the claim exists, so no other journal
    // can observe this claim without its holder.
    const release=await tryLock(id);if(locks&&!release)return false;
    let claimed=false;
    try{
     // Crypto completes before opening the transaction. The run revision is
     // rechecked atomically with claim insertion, so a cancelled outbox cannot
     // be claimed after the cancellation's state CAS has committed.
     claimed=await transaction(['runs','claims'],'readwrite',(tx,done)=>{
      const read=tx.objectStore('runs').get(runKey);
      read.onsuccess=()=>{
       if(read.result?.revision!==expected){done(false);return;}
       const r=tx.objectStore('claims').add(true,[ownerId,runId,id]);
       r.onsuccess=()=>done(true);
       r.onerror=event=>{if(r.error?.name==='ConstraintError'){event.preventDefault();event.stopPropagation();done(false);}};
      };
     });
    }finally{if(!claimed)release?.();}
    if(!claimed)return false;
    ownClaims.add(id);if(release)held.set(id,release);
    return true;
   },
   async recordOutcome(effect,event){
    effectID(effect?.id);if(!outcomeMatches(effect,event))throw new Error('FOREIGN_OUTCOME');
    const envelope=await seal({effect,event},'outcome',effect.id);
    await transaction(['outcomes'],'readwrite',tx=>{tx.objectStore('outcomes').add({ownerId,runId,effectId:effect.id,envelope});});
    releaseClaim(effect.id); // the claim ends only once its outcome is durable
   },
   async outcomes(){
    const rows=await transaction(['outcomes'],'readonly',(tx,done)=>{const r=tx.objectStore('outcomes').index('ownerRun').getAll(runKey);r.onsuccess=()=>done(r.result);});
    return Promise.all(rows.map(row=>unseal(row.envelope,'outcome',row.effectId)));
   },
   async loadOutcome(id,kind){
    effectID(id);
    const {event,any}=await recordedOutcome(id,kind);
    if(event||any)return event;
    // A concurrent writer may record first; its outcome is then returned.
    return await strandedOutcome(id,kind)??(await recordedOutcome(id,kind)).event;
   },
   close(){closed=true;for(const id of [...held.keys()])releaseClaim(id);db.close();}
  };
 }catch(error){db.close();throw error;}
}
