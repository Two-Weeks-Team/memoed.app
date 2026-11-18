const encoder=new TextEncoder();
const check=(value,message)=>{if(!value)throw Error(message);};
async function seedAckCase(store,vectors,c,withOutcome){
 const scenario=vectors.scenarios[c.scenarioIndex],sourceId=scenario.begin.state.source.id;
 for(const index of c.prerequisites)for(const step of vectors.scenarios[index].steps)await store.execute(step.prepared.effect,{sourceId:vectors.scenarios[index].begin.state.source.id,generation:1,originalBytes:encoder.encode(vectors.originalText)});
 const journal=store.journal(scenario.name,sourceId,1);check(await journal.commit(0,scenario.begin),'ACK fixture begin');
 for(let n=0;n<=c.stepIndex;n++){
  const step=scenario.steps[n],saved=await journal.load(scenario.name);
  if(saved.state.revision!==step.prepared.state.revision)check(await journal.commit(saved.state.revision,step.prepared),'ACK prepared CAS');
  check(await journal.claim(step.prepared.effect.id,step.prepared.state.revision),'ACK effect claim');
  const event=await store.execute(step.prepared.effect,{sourceId,generation:1});
  if(n<c.stepIndex||withOutcome)await journal.recordOutcome(step.prepared.effect,event);
  if(n<c.stepIndex)check(await journal.commit(step.prepared.state.revision,step.next),'ACK intermediate advance');
 }
}
async function finishAckCase(store,vectors,c,withOutcome){
 const scenario=vectors.scenarios[c.scenarioIndex],sourceId=scenario.begin.state.source.id,step=scenario.steps[c.stepIndex],effect=step.prepared.effect;
 const authority={schemaVersion:1,policyVersion:1,ownerId:'owner-synthetic',confirmed:true,sequence:0,tombstones:[]};
 await store.recover(authority);await store.recover(authority);
 const journal=store.journal(scenario.name,sourceId,1),saved=await journal.load(scenario.name);
 check(saved.state.revision===step.prepared.state.revision,'ACK journal lost');
 check(!await journal.claim(effect.id,step.prepared.state.revision),'ACK claim lost');
 const outcome=await journal.loadOutcome(effect.id,effect.kind);
 check(withOutcome?JSON.stringify(outcome)===JSON.stringify(step.event):outcome===null,'ACK outcome lifetime');
 check(await journal.commit(saved.state.revision,c.restored),'Core restore CAS');
 check(await journal.commit(c.restored.state.revision,c.prepared),'Core query preparation CAS');
 check(await journal.claim(c.prepared.effect.id,c.prepared.state.revision),'query claim');
 const event=await store.execute(c.prepared.effect,{sourceId,generation:1});
 check(JSON.stringify(event)===JSON.stringify(c.event),'exact delete/revoke receipt lost on purge');
 await journal.recordOutcome(c.prepared.effect,event);check(await journal.commit(c.prepared.state.revision,c.next),'Core reconciled advance');
 check(await store.stagedOriginal(scenario.begin.state.source.id==='source-synthetic'?'original-synthetic':'original-revoke')===null,'ACK recovery restored original');
}
globalThis.storeTests=async()=>{
 const checks=[];
 try {
  const {openProtectedStore}=await import('/adapters/web/store/protected-store.mjs');
  const vectors=await fetch('/target/store-vectors.json').then(r=>r.json());
  const database='memoed-store-fixture-'+crypto.randomUUID();
  let store;
  try {
   store=await openProtectedStore({database,ownerId:'owner-synthetic'});
   const bytes=encoder.encode('합성 원문');
   await store.putOriginal({sourceId:'source-a',handle:'original-a',bytes});
   store.close();
   store=await openProtectedStore({database,ownerId:'owner-synthetic'});
   check(new TextDecoder().decode(await store.stagedOriginal('original-a'))==='합성 원문','encrypted original lost on reopen');
   checks.push('encrypted original survives a new connection');
   const fixtureDatabase='memoed-core-store-fixture-'+crypto.randomUUID();
   let current=await openProtectedStore({database:fixtureDatabase,ownerId:'owner-synthetic'});
   const expectFailure=async(fn,code)=>{try{await fn();}catch(e){check(String(e).includes(code),'unexpected failure '+e);return;}throw Error('expected '+code);};
   const authority={schemaVersion:1,policyVersion:1,ownerId:'owner-synthetic',confirmed:true,sequence:0,tombstones:[]};
   const run=async scenario=>{
    const sourceId=scenario.begin.state.source.id,generation=await current.generation();
    const journal=current.journal(scenario.name,sourceId,generation);
    check(await journal.commit(0,scenario.begin),'initial journal CAS');
    for(const step of scenario.steps){
     const prepared=step.prepared;
     const saved=await journal.load(scenario.name);
     if(prepared.state.revision!==saved.state.revision)check(await journal.commit(saved.state.revision,prepared),'prepared CAS');
     check(await journal.claim(prepared.effect.id,prepared.state.revision),'claim current pending');
     check(!await journal.claim(prepared.effect.id,prepared.state.revision),'duplicate durable claim');
     const event=await current.execute(prepared.effect,{sourceId,generation,originalBytes:encoder.encode(vectors.originalText)});
     check(JSON.stringify(event)===JSON.stringify(step.event),'exact Core receipt bytes/fields differ');
     await journal.recordOutcome(prepared.effect,event);
     check(JSON.stringify(await journal.loadOutcome(prepared.effect.id,prepared.effect.kind))===JSON.stringify(event),'outcome recovery');
     check(await journal.commit(prepared.state.revision,step.next),'completed CAS');
    }
    return journal;
   };
   try {
    await expectFailure(()=>current.projections(),'SEARCH_NOT_READY');
    await current.recover(authority);
    const journal=await run(vectors.scenarios[0]);
    const foreign=current.journal('ingest-a','source-b',1);
    await expectFailure(()=>foreign.load('ingest-a'),'FOREIGN_JOURNAL');
    await expectFailure(()=>foreign.claim('ingest-a:1',1),'FOREIGN_JOURNAL');
    await expectFailure(()=>foreign.loadOutcome('ingest-a:1','stage_original'),'FOREIGN_JOURNAL');
    const firstEffect=vectors.scenarios[0].steps[0].prepared.effect;
    await expectFailure(()=>foreign.recordOutcome(firstEffect,vectors.scenarios[0].steps[0].event),'FOREIGN_JOURNAL');
    await expectFailure(()=>journal.recordOutcome({...firstEffect,kind:'invoke_sdk'},vectors.scenarios[0].steps[0].event),'UNCLAIMED_OR_DIFFERENT_EFFECT');
    checks.push('journal run/source binding rejects cross-source load, claim and outcome');
    await expectFailure(()=>current.execute({kind:'query_receipt',id:'foreign-query:1',idempotencyKey:'foreign-query-key',targetKey:firstEffect.idempotencyKey,targetId:firstEffect.id},{sourceId:'source-b',generation:1}),'FOREIGN_RECEIPT');
    checks.push('receipt lookup rejects a foreign source');
    check((await current.pending()).length===0,'index outbox not drained');
    check((await current.projections()).length===1,'indexed source not visible');
    current.close();current=await openProtectedStore({database:fixtureDatabase,ownerId:'owner-synthetic'});
    check(new TextDecoder().decode(await current.original('source-synthetic'))===vectors.originalText,'reopen original');
    await expectFailure(()=>current.projections(),'SEARCH_NOT_READY');
    await current.recover(authority);
    check((await current.projections()).length===1,'cache not rebuilt from canonical data');
    check(await current.journal('ingest-a','source-synthetic',1).claim('ingest-a:1',1)===false,'reopen reclaimed effect');
    checks.push('actual Core ingest and crash-safe journal, claim, exact receipts and reopen rebuild');
    await run(vectors.scenarios[1]);
    let source=await current.source('source-synthetic');
    check(source.content.body===vectors.originalText&&source.correction.body==='수정된 합성 계획','original/interpretation/correction conflated');
    checks.push('correction and original remain distinct');
    await run(vectors.scenarios[2]);check((await current.projections()).length===0,'hidden source leaked');
    await run(vectors.scenarios[3]);check((await current.projections()).length===1,'unhide failed');
    await run(vectors.scenarios[5]); // independent B must survive A purge
    const beforeB=JSON.stringify(await current.source('source-delete'));
    const oldIndex=vectors.scenarios[0].steps.at(-1).prepared.effect;
    await run(vectors.scenarios[4]);
    check(await current.stagedOriginal('original-synthetic')===null,'purged original accessible');
    check(JSON.stringify(await current.source('source-delete'))===beforeB,'A purge lost B canonical');
    await expectFailure(()=>current.execute(oldIndex,{sourceId:'source-synthetic',generation:1}),'STALE_PROJECTION');
    checks.push('delete purge rejects stale index and preserves independent source');
    await run(vectors.scenarios[7]);await run(vectors.scenarios[8]);
    check(await current.stagedOriginal('original-revoke')===null,'revoke retained original');
    await run(vectors.scenarios[9]);await run(vectors.scenarios[10]);await run(vectors.scenarios[11]);await run(vectors.scenarios[12]);
    const missing=await current.source('source-missing');
    check(missing.status==='origin_missing'&&missing.original.availability==='missing'&&missing.original.handle===null,'unhide invented missing original');
    await expectFailure(()=>current.original('source-missing'),'ORIGINAL_UNAVAILABLE');
    checks.push('revoke purges and missing-origin hide/unhide/correction preserve missing bytes');
    const generation=await current.generation();await current.deleteAll();
    await expectFailure(()=>current.execute(vectors.scenarios[5].steps[0].prepared.effect,{sourceId:'source-delete',generation}),'STALE_WORK_GENERATION');
    await expectFailure(()=>current.execute(vectors.scenarios[5].steps[1].prepared.effect,{sourceId:'source-delete'}),'INVALID_REVISION');
    await expectFailure(()=>current.putOriginal({sourceId:'source-delete',handle:'late-restored-original',bytes:encoder.encode(vectors.originalText)}),'SOURCE_REMOVED');
    check(await current.source('source-delete')===null,'full delete retained canonical user row');
    check((await current.tombstone('source-delete')).sourceId==='source-delete','full delete lost resurrection barrier');
    checks.push('full delete rejects old and missing work generation');
    for(const c of vectors.ackLossCases)for(const withOutcome of [false,true]){
     const name='memoed-ack-'+crypto.randomUUID();let ack=await openProtectedStore({database:name,ownerId:'owner-synthetic'});
     try{await seedAckCase(ack,vectors,c,withOutcome);ack.close();ack=await openProtectedStore({database:name,ownerId:'owner-synthetic'});await finishAckCase(ack,vectors,c,withOutcome);}
     finally{ack.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(name);q.onsuccess=r;q.onerror=()=>j(q.error);});}
    }
    checks.push('delete/revoke commit/index ACK and outcome gaps survive repeated restart purge and exact Core receipt reconciliation');
    const conflictName='memoed-conflict-'+crypto.randomUUID();const conflict=await openProtectedStore({database:conflictName,ownerId:'owner-synthetic'});
    try{
     const first=vectors.scenarios[0].steps[0].prepared.effect;
     await conflict.execute(first,{sourceId:'source-synthetic',generation:1,originalBytes:encoder.encode(vectors.originalText)});
     await expectFailure(()=>conflict.execute(vectors.collision.effect,{sourceId:'source-synthetic',generation:1,originalBytes:encoder.encode(vectors.collision.originalText)}),'ORIGINAL_CONFLICT');
     check(new TextDecoder().decode(await conflict.stagedOriginal('original-synthetic'))===vectors.originalText,'conflict overwrote original');
     const missing=await conflict.execute({kind:'query_receipt',id:'query-conflict:1',idempotencyKey:'query-conflict',targetId:vectors.collision.effect.id,targetKey:vectors.collision.effect.idempotencyKey},{sourceId:'source-synthetic',generation:1});
     check(missing.type==='receipt_absent','conflict wrote false success receipt');
     checks.push('different actual Core stage bytes for same handle reject without overwrite or receipt');
    }finally{conflict.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(conflictName);q.onsuccess=r;q.onerror=()=>j(q.error);});}
    const {createSourceStorePorts}=await import('/adapters/web/store/protected-store.mjs');
    const cancelledName='memoed-cancel-'+crypto.randomUUID();const cancelled=await openProtectedStore({database:cancelledName,ownerId:'owner-synthetic'});
    try{
     for(const phase of ['before','during','factory']){
      let loads=0,calls=0;const controller=new AbortController(),factory=new AbortController();
      if(phase==='before')controller.abort();if(phase==='factory')factory.abort();
      const ports=createSourceStorePorts({store:{execute(...args){calls++;return cancelled.execute(...args);}},sourceId:'source-synthetic',generation:1,missingSourceEpoch:3,clock:()=>20,signal:factory.signal,original:async()=>{loads++;controller.abort();return encoder.encode(vectors.originalText);}});
      await expectFailure(()=>ports.execute(vectors.scenarios[0].steps[0].prepared.effect,{signal:controller.signal}),'AbortError');
      check(calls===0&&loads===(phase==='during'?1:0),'cancelled port loaded or persisted bytes');
      check(await cancelled.stagedOriginal('original-synthetic')===null,'cancelled port persisted original');
     }
     checks.push('per-call and factory abort signals stop original loading/Store writes before and after await');
    }finally{cancelled.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(cancelledName);q.onsuccess=r;q.onerror=()=>j(q.error);});}
    // Inject an actual IDB transaction abort after a Source write has been
    // enqueued but before its outbox is put. No fake Store receipt is returned.
    const abortedDatabase='memoed-abort-'+crypto.randomUUID();
    const aborted=await openProtectedStore({database:abortedDatabase,ownerId:'owner-synthetic'});
    const originalPut=IDBObjectStore.prototype.put;
    try{
     const initial=vectors.scenarios[0].steps;
     await aborted.execute(initial[0].prepared.effect,{sourceId:'source-synthetic',generation:1,originalBytes:encoder.encode(vectors.originalText)});
     let injected=false;
     IDBObjectStore.prototype.put=function(value,key){if(this.name==='records'&&value.kind==='outbox'&&!injected){injected=true;this.transaction.abort();}return originalPut.call(this,value,key);};
     let failed=false;try{await aborted.execute(initial[1].prepared.effect,{sourceId:'source-synthetic',generation:1});}catch{failed=true;}
     IDBObjectStore.prototype.put=originalPut;
     check(injected&&failed,'IDB abort did not fire');
     check(await aborted.source('source-synthetic')===null&&(await aborted.pending()).length===0,'Source/outbox split after aborted TX');
     check(new TextDecoder().decode(await aborted.stagedOriginal('original-synthetic'))===vectors.originalText,'abort lost existing original');
     await aborted.execute(initial[1].prepared.effect,{sourceId:'source-synthetic',generation:1});
     check((await aborted.pending()).length===1,'retry did not persist paired outbox');
     checks.push('actual IndexedDB mid-TX abort rolls back Source/outbox/receipt and preserves original');
    }finally{IDBObjectStore.prototype.put=originalPut;aborted.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(abortedDatabase);q.onsuccess=r;q.onerror=()=>j(q.error);});}
    const matrixName='memoed-all-tx-'+crypto.randomUUID(),matrix=await openProtectedStore({database:matrixName,ownerId:'owner-synthetic'});
    try{
     let faults=0;
     for(const scenario of vectors.scenarios)for(const step of scenario.steps){
      const effect=step.prepared.effect,sourceId=scenario.begin.state.source.id;
      if(effect.kind==='commit_source'){
       const before=JSON.stringify(await matrix.source(sourceId)),pending=JSON.stringify(await matrix.pending());let fired=false,failed=false;
       IDBObjectStore.prototype.put=function(value,key){if(this.name==='records'&&value.kind==='outbox'&&!fired){fired=true;this.transaction.abort();}return originalPut.call(this,value,key);};
       try{await matrix.execute(effect,{sourceId,generation:1});}catch{failed=true;}finally{IDBObjectStore.prototype.put=originalPut;}
       check(fired&&failed,'TX boundary absent for '+scenario.name);check(JSON.stringify(await matrix.source(sourceId))===before&&JSON.stringify(await matrix.pending())===pending,'split Source/outbox for '+scenario.name);faults++;
      }
      const event=await matrix.execute(effect,{sourceId,generation:1,originalBytes:encoder.encode(vectors.originalText)});check(JSON.stringify(event)===JSON.stringify(step.event),'retried Core receipt '+scenario.name);
     }
     check(faults===13,'all mutation TX denominator');checks.push('all13 actual Core mutations preserve canonical Source/outbox on injected IndexedDB TX abort');
    }finally{IDBObjectStore.prototype.put=originalPut;matrix.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(matrixName);q.onsuccess=r;q.onerror=()=>j(q.error);});}
    const raceName='memoed-index-delete-'+crypto.randomUUID(),writer=await openProtectedStore({database:raceName,ownerId:'owner-synthetic'}),deleter=await openProtectedStore({database:raceName,ownerId:'owner-synthetic'});
    const encrypt=SubtleCrypto.prototype.encrypt;let releaseCrypto;
    try{
     await writer.recover(authority);
     for(const index of [0,1,2])for(const step of vectors.scenarios[index].steps)await writer.execute(step.prepared.effect,{sourceId:'source-synthetic',generation:1,originalBytes:encoder.encode(vectors.originalText)});
     await writer.execute(vectors.scenarios[3].steps[0].prepared.effect,{sourceId:'source-synthetic',generation:1});
     let reached;const entered=new Promise(r=>reached=r),barrier=new Promise(r=>releaseCrypto=r);let paused=false;
     SubtleCrypto.prototype.encrypt=async function(algorithm,...args){
      const aad=algorithm?.additionalData?JSON.parse(new TextDecoder().decode(algorithm.additionalData)):null;
      if(!paused&&aad?.kind==='projection'&&aad?.sourceId==='source-synthetic'){paused=true;reached();await barrier;}
      return encrypt.call(this,algorithm,...args);
     };
     const indexed=writer.execute(vectors.scenarios[3].steps[1].prepared.effect,{sourceId:'source-synthetic',generation:1});
     await Promise.race([entered,new Promise((_,j)=>setTimeout(()=>j(Error('index barrier not reached')),5000))]);
     let deletionFinished=false;const deletion=deleter.execute(vectors.scenarios[4].steps[0].prepared.effect,{sourceId:'source-synthetic',generation:1}).finally(()=>deletionFinished=true);
     await new Promise(r=>setTimeout(r,20));check(!deletionFinished,'delete bypassed active index coordinator');releaseCrypto();await indexed;await deletion;SubtleCrypto.prototype.encrypt=encrypt;
     check((await writer.source('source-synthetic')).status==='deleted'&&(await writer.projections()).length===0,'late index visible after serialized delete');
     await writer.execute(vectors.scenarios[4].steps[1].prepared.effect,{sourceId:'source-synthetic',generation:1});
     checks.push('two Store connections serialize paused check-to-cache index commit with deletion and expose no stale projection');
    }finally{releaseCrypto?.();SubtleCrypto.prototype.encrypt=encrypt;writer.close();deleter.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(raceName);q.onsuccess=r;q.onerror=()=>j(q.error);});}
    const recoveryDatabase='memoed-partial-'+crypto.randomUUID();
    let interrupted=await openProtectedStore({database:recoveryDatabase,ownerId:'owner-synthetic'});
    const snapshot=count=>({...authority,sequence:3,tombstones:Array.from({length:count},(_,n)=>({sourceId:'deleted-'+n,sourceEpoch:2,rowRevision:2}))});
    try{
     let fired=false;IDBObjectStore.prototype.put=function(value,key){if(this.name==='records'&&value.kind==='tombstone'&&value.id==='deleted-70'&&!fired){fired=true;this.transaction.abort();}return originalPut.call(this,value,key);};
     let failed=false;try{await interrupted.recover(snapshot(80));}catch{failed=true;}
     IDBObjectStore.prototype.put=originalPut;check(fired&&failed,'partial recovery fault not reached');
     interrupted.close();interrupted=await openProtectedStore({database:recoveryDatabase,ownerId:'owner-synthetic'});
     await expectFailure(()=>interrupted.recover({...authority,sequence:2}),'STALE_AUTHORITY');
     await expectFailure(()=>interrupted.recover(snapshot(65)),'AUTHORITY_SNAPSHOT_CONFLICT');
     await expectFailure(()=>interrupted.projections(),'SEARCH_NOT_READY');
     await interrupted.recover(snapshot(80));check((await interrupted.tombstone('deleted-79')).sourceEpoch===2,'latest recovery not completed');
     checks.push('partial IDB recovery persists high-water snapshot and resumes purge before search');
    }finally{IDBObjectStore.prototype.put=originalPut;interrupted.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(recoveryDatabase);q.onsuccess=r;q.onerror=()=>j(q.error);});}
   }finally{current?.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(fixtureDatabase);q.onsuccess=r;q.onerror=()=>j(q.error);q.onblocked=()=>j(Error('core fixture DB still open'));});}
  }finally{store?.close();await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(database);q.onsuccess=r;q.onerror=()=>j(q.error);q.onblocked=()=>j(Error('fixture DB still open'));});}
  const {recoveryScopesOriginals,recoveryRejectsMisboundTombstone}=await import('./web-recovery-cases.mjs');
  await recoveryScopesOriginals(openProtectedStore,vectors);
  checks.push('v1 recovery rebuilds and purges without materializing own or peer originals');
  await recoveryRejectsMisboundTombstone(openProtectedStore,vectors);
  checks.push('v1 recovery rejects a misbound tombstone before purge or search');
  return {passed:checks.length,failed:0,checks};
 }catch(error){return {passed:checks.length,failed:1,checks,error:String(error),stack:error.stack};}
};

// Called in separate browser processes by the driver, sharing only this owned
// persistent profile. The raw IDB reader is independent of Store decryption.
globalThis.storeRestartStage=async stage=>{
 const {openProtectedStore}=await import('/adapters/web/store/protected-store.mjs');
 const database='memoed-restart-fixture',ownerId='owner-synthetic';
 const raw=async(names,mode,operation)=>{
  const db=await new Promise((r,j)=>{const q=indexedDB.open(database);q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error);});
  try{return await new Promise((r,j)=>{let output;const tx=db.transaction(names,mode);tx.oncomplete=()=>r(output);tx.onabort=()=>j(tx.error);operation(tx,x=>output=x);});}finally{db.close();}
 };
 const rejected=async(fn,code)=>{try{await fn();}catch(e){check(String(e).includes(code),'unexpected '+e);return;}throw Error('expected '+code);};
 if(stage==='seed-delete-ack'||stage==='recover-delete-ack'){
  const vectors=await fetch('/target/store-vectors.json').then(r=>r.json()),c=vectors.ackLossCases.find(x=>x.scenarioIndex===4&&x.stepIndex===1),name='memoed-delete-ack-process';
  const store=await openProtectedStore({database:name,ownerId});try{if(stage==='seed-delete-ack')await seedAckCase(store,vectors,c,true);else await finishAckCase(store,vectors,c,true);}finally{store.close();}
  if(stage==='recover-delete-ack')await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(name);q.onsuccess=r;q.onerror=()=>j(q.error);});
  return stage==='seed-delete-ack'?'deletion outcome committed before state advance in old process':'new process purges and reconciles exact deletion receipt/outcome';
 }
 if(stage==='seed'){
  const s=await openProtectedStore({database,ownerId});try{await s.putOriginal({sourceId:'source-a',handle:'original-a',bytes:encoder.encode('PERSISTENT SYNTHETIC SECRET')});}finally{s.close();}
  return 'seed committed';
 }
 if(stage==='reopen'){
  const s=await openProtectedStore({database,ownerId});try{
   check(new TextDecoder().decode(await s.stagedOriginal('original-a'))==='PERSISTENT SYNTHETIC SECRET','new-process reopen');
   check(await s.rotateKey()===2,'rotation version');
   await s.putOriginal({sourceId:'source-b',handle:'original-b',bytes:encoder.encode('NEW KEY ORIGINAL')});
  }finally{s.close();}
  return 'new process decrypts old original and rotates key';
 }
 if(stage==='tamper'){
  const s=await openProtectedStore({database,ownerId});try{
   check(new TextDecoder().decode(await s.stagedOriginal('original-a'))==='PERSISTENT SYNTHETIC SECRET','old key after rotation');
   check(new TextDecoder().decode(await s.stagedOriginal('original-b'))==='NEW KEY ORIGINAL','new key after rotation');
   await raw(['records'],'readwrite',tx=>{const rows=tx.objectStore('records');const q=rows.get([ownerId,'original','original-a']);q.onsuccess=()=>rows.put(q.result,[ownerId,'original','wrong-handle']);});
   await rejected(()=>s.stagedOriginal('wrong-handle'),'RECORD_BINDING_FAILED');
   await raw(['records'],'readwrite',tx=>{const rows=tx.objectStore('records');const q=rows.get([ownerId,'original','original-a']);q.onsuccess=()=>{const row=q.result;row.envelope.ciphertext=new Uint8Array(row.envelope.ciphertext).map((b,i)=>i===0?b^1:b).buffer;rows.put(row,[ownerId,'original','original-a']);};});
   await rejected(()=>s.stagedOriginal('original-a'),'PAYLOAD_AUTHENTICATION_FAILED');
   const keys=await raw(['keys'],'readonly',(tx,done)=>{const q=tx.objectStore('keys').getAll();q.onsuccess=()=>done(q.result);});
   check(keys.every(k=>k.key.extractable===false),'extractable persistent key');
   const rows=await raw(['records'],'readonly',(tx,done)=>{const q=tx.objectStore('records').getAll();q.onsuccess=()=>done(q.result);});
   check(!JSON.stringify(rows).includes('PERSISTENT SYNTHETIC SECRET'),'plaintext record payload');
  }finally{s.close();}
  return 'rotation, record identity, ciphertext authentication and nonextractable keys checked';
 }
 if(stage==='keyloss'){
  await raw(['keys'],'readwrite',tx=>tx.objectStore('keys').delete([ownerId,2]));
  const before=await raw(['records'],'readonly',(tx,done)=>{const q=tx.objectStore('records').count();q.onsuccess=()=>done(q.result);});
  await rejected(()=>openProtectedStore({database,ownerId}),'KEY_MISSING_OR_INVALID');
  const after=await raw(['records'],'readonly',(tx,done)=>{const q=tx.objectStore('records').count();q.onsuccess=()=>done(q.result);});
  check(before===after,'missing key erased ciphertext');
  await new Promise((r,j)=>{const q=indexedDB.deleteDatabase(database);q.onsuccess=r;q.onerror=()=>j(q.error);q.onblocked=()=>j(Error('restart DB still open'));});
  return 'missing active key rejects without deletion or fresh key';
 }
 throw Error('unknown stage');
};
