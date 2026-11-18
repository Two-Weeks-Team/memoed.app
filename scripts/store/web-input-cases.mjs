// Real Store/WebCrypto and actual CLI Core via the driver's bounded RPC.
const encoder=new TextEncoder(),decoder=new TextDecoder(),ownerId='owner-synthetic';
const check=(value,message)=>{if(!value)throw Error(message);};
const deadline=p=>Promise.race([p,new Promise((_,reject)=>setTimeout(()=>reject(Error('INPUT_BARRIER_NOT_REACHED')),5000))]);
export async function inputOwnershipCases(){
 const {openProtectedStore,createSourceStorePorts}=await import('/adapters/web/store/protected-store.mjs');
 const {digest:hash,canonical}=await import('/adapters/web/store/key-store.mjs');
 const vectors=await fetch('/target/store-vectors.json').then(r=>r.json()),scenario=vectors.scenarios[0],prepared=scenario.steps[0].prepared,expected=prepared.effect,sourceId=prepared.state.source.id,results=[];
 const original=encoder.encode(vectors.originalText);
 async function test(name,body){
  const database='memoed-input-'+crypto.randomUUID();let store;
  try{store=await openProtectedStore({database,ownerId});await store.recover({schemaVersion:1,policyVersion:1,ownerId,confirmed:true,sequence:2,tombstones:[]});results.push({name,passed:true,...await body(store,database)});}
  catch(error){results.push({name,passed:false,error:String(error),evidence:error.evidence});}
  finally{store?.close();await new Promise((resolve,reject)=>{const q=indexedDB.deleteDatabase(database);q.onsuccess=resolve;q.onerror=()=>reject(q.error);q.onblocked=()=>reject(Error('INPUT_DATABASE_STILL_OPEN'));});}
 }
 const view=()=>{const backing=new Uint8Array(original.length+11);backing.fill(33);backing.set(original,5);return {backing,bytes:new Uint8Array(backing.buffer,5,original.length)};};
 async function finish(store,result){
  let retry,retryError;try{retry=await store.execute(structuredClone(expected),{sourceId,generation:1,originalBytes:original});}catch(error){retryError=String(error);}
  const staged=await store.stagedOriginal(expected.original.handle),storedHash=staged?await hash(staged):null;
  const authority=await store.authority(sourceId,prepared.state.version.sourceEpoch,20);
  const next=await globalThis.storeCoreRequest({schemaVersion:1,operation:'source_advance',state:prepared.state,expectedRevision:prepared.state.revision,nowMs:20,clockDomain:'store-fixture-clock',authority,event:result});
  const evidence={result,retry,retryError,storedHash,storedLength:staged?.length,coreAdvanceOK:next.ok,coreAdvanceError:next.error};
  if(next.ok){
   const commit=await globalThis.storeCoreRequest({schemaVersion:1,operation:'source_prepare_effect',state:next.result.state,expectedRevision:next.result.state.revision,nowMs:20,clockDomain:'store-fixture-clock',authority});
   evidence.coreCommitPrepared=commit.ok&&commit.result.effect?.kind==='commit_source';
   if(evidence.coreCommitPrepared)try{
    const event=await store.execute(commit.result.effect,{sourceId,generation:1});
    const advanced=await globalThis.storeCoreRequest({schemaVersion:1,operation:'source_advance',state:commit.result.state,expectedRevision:commit.result.state.revision,nowMs:20,clockDomain:'store-fixture-clock',authority:await store.authority(sourceId,prepared.state.version.sourceEpoch,20),event});
    evidence.coreCommitAccepted=advanced.ok&&advanced.result.state.committed;
   }catch(error){evidence.commitError=String(error);}
  }
  try{
   check(next.ok&&next.result.state.originalStaged,'actual Core rejected stage receipt');
   check(result.receipt.handle===expected.original.handle&&storedHash===result.receipt.sha256&&staged.length===result.receipt.bytes,'receipt differs from durable original');
   check(!retryError&&JSON.stringify(retry)===JSON.stringify(result),'idempotent retry differs');
   check(evidence.coreCommitPrepared&&evidence.coreCommitAccepted,'actual Core commit failed: '+evidence.commitError);
   check(decoder.decode(await store.original(sourceId))===vectors.originalText,'committed original changed');
   return evidence;
  }catch(error){error.evidence=evidence;throw error;}
 }
 for(const boundary of ['effect-lock','effect-fingerprint','effect-loader','bytes-lock','bytes-hash','bytes-encrypt','loader-bytes-hash'])await test(boundary+' keeps captured input through receipt and actual Core commit',async(store,database)=>{
  const supplied=structuredClone(expected),input=view(),digest=SubtleCrypto.prototype.digest,encrypt=SubtleCrypto.prototype.encrypt;
  let release,entered,operation,holder,paused=false;
  const reached=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>release=resolve);
  const pause=async()=>{paused=true;entered();await barrier;};
  try{
   SubtleCrypto.prototype.digest=async function(algorithm,data){
    let parsed;try{parsed=JSON.parse(decoder.decode(data));}catch{}
    if(!paused&&boundary==='effect-fingerprint'&&parsed?.effect?.kind==='stage_original')await pause();
    const result=await digest.call(this,algorithm,data);
    if(!paused&&['bytes-hash','loader-bytes-hash'].includes(boundary)&&decoder.decode(data)===vectors.originalText)await pause();
    return result;
   };
   SubtleCrypto.prototype.encrypt=async function(algorithm,key,data){const identity=JSON.parse(decoder.decode(algorithm.additionalData));if(!paused&&boundary==='bytes-encrypt'&&identity.kind==='original')await pause();return encrypt.call(this,algorithm,key,data);};
   const ports=createSourceStorePorts({store,sourceId,generation:1,missingSourceEpoch:3,clock:()=>20,original:async()=>{if(boundary==='effect-loader')await pause();return input.bytes;}});
   if(boundary.endsWith('-lock')){holder=navigator.locks.request('memoed-store:'+database,async()=>{await pause();});await deadline(reached);operation=store.execute(supplied,{sourceId,generation:1,originalBytes:input.bytes});}
   else{operation=boundary.includes('loader')?ports.execute(supplied,{}):store.execute(supplied,{sourceId,generation:1,originalBytes:input.bytes});await deadline(reached);}
   if(boundary.startsWith('effect'))supplied.original.handle='mutated-original-synthetic';else input.backing.fill(120);
   release();await holder;const result=await operation;
   SubtleCrypto.prototype.digest=digest;SubtleCrypto.prototype.encrypt=encrypt;
   return await finish(store,result);
  }finally{release?.();await holder;await operation?.catch(()=>{});SubtleCrypto.prototype.digest=digest;SubtleCrypto.prototype.encrypt=encrypt;}
 });
 // A thin port must take ownership before invoking caller-controlled abort
 // checks or handing the loader's reusable view to another async interface.
 await test('thin port copies loader result before caller abort hook',async(store)=>{
  const input=view();const ports=createSourceStorePorts({store,sourceId,generation:1,missingSourceEpoch:3,clock:()=>20,original:async()=>input.bytes});let calls=0;
  const result=await ports.execute(structuredClone(expected),{signal:{throwIfAborted(){if(++calls===2)input.backing.fill(120);}}});
  return {...await finish(store,result),abortChecks:calls};
 });
 for(const boundary of ['lock','encrypt'])await test('direct putOriginal '+boundary+' owns exact nonzero-offset bytes',async(store,database)=>{
  const input=view(),encrypt=SubtleCrypto.prototype.encrypt;let release,entered,holder,operation,paused=false;
  const reached=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>release=resolve);
  try{
   if(boundary==='lock'){holder=navigator.locks.request('memoed-store:'+database,async()=>{entered();await barrier;});await deadline(reached);}
   else SubtleCrypto.prototype.encrypt=async function(algorithm,key,data){const identity=JSON.parse(decoder.decode(algorithm.additionalData));if(!paused&&identity.kind==='original'){paused=true;entered();await barrier;}return encrypt.call(this,algorithm,key,data);};
   operation=store.putOriginal({sourceId,handle:'original-direct',bytes:input.bytes});if(boundary==='encrypt')await deadline(reached);
   input.backing.fill(120);release();await holder;await operation;SubtleCrypto.prototype.encrypt=encrypt;
   const staged=await store.stagedOriginal('original-direct');check(staged.length===original.length&&await hash(staged)===expected.original.sha256,'direct original did not preserve exact caller view');
   await store.putOriginal({sourceId,handle:'original-direct',bytes:original});let rejected=false;try{await store.putOriginal({sourceId,handle:'original-direct',bytes:input.bytes});}catch{rejected=true;}check(rejected,'conflicting retry replaced original');
   return {storedHash:await hash(staged),length:staged.length,conflictingRetryRejected:rejected};
  }finally{release?.();await holder;await operation?.catch(()=>{});SubtleCrypto.prototype.encrypt=encrypt;}
 });
 for(const boundary of ['lock','claim-decrypt','claim-decrypt-effect'])await test('journal outcome '+boundary+' owns event through durable retry and Core advance',async(store,database)=>{
  const journal=store.journal(scenario.name,sourceId,1),decrypt=SubtleCrypto.prototype.decrypt;let release,entered,holder,operation,paused=false;
  const reached=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>release=resolve);
  try{
   check(await journal.commit(0,scenario.begin),'initial journal CAS');check(await journal.commit(scenario.begin.state.revision,prepared),'prepared journal CAS');check(await journal.claim(expected.id,prepared.state.revision),'durable claim');
   const event=await store.execute(structuredClone(expected),{sourceId,generation:1,originalBytes:original}),correct=structuredClone(event),suppliedEffect=structuredClone(expected);
   if(boundary==='lock'){holder=navigator.locks.request('memoed-store:'+database,async()=>{entered();await barrier;});await deadline(reached);}
   else SubtleCrypto.prototype.decrypt=async function(algorithm,...args){const result=await decrypt.call(this,algorithm,...args),identity=JSON.parse(decoder.decode(algorithm.additionalData));if(!paused&&identity.kind==='claim'){paused=true;entered();await barrier;}return result;};
   operation=journal.recordOutcome(suppliedEffect,event);if(boundary.startsWith('claim-decrypt'))await deadline(reached);
   if(boundary!=='claim-decrypt-effect'){event.effectId='foreign-run:1';event.receipt.handle='mutated-original-synthetic';}if(boundary!=='claim-decrypt')suppliedEffect.original.handle='mutated-effect-original';release();await holder;await operation;SubtleCrypto.prototype.decrypt=decrypt;
   let loaded,loadError,retryError;try{loaded=await journal.loadOutcome(expected.id,expected.kind);}catch(error){loadError=String(error);}try{await journal.recordOutcome(expected,correct);}catch(error){retryError=String(error);}
   const evidence={loadError,retryError,loaded};
   try{check(!loadError&&!retryError&&canonical(loaded)===canonical(correct),'caller mutation poisoned durable outcome or retry');return {...await finish(store,loaded),outcomeRetryAccepted:true};}catch(error){error.evidence??=evidence;throw error;}
  }finally{release?.();await holder;await operation?.catch(()=>{});SubtleCrypto.prototype.decrypt=decrypt;}
 });
 await test('journal commit lock captures state and keeps CAS/claim/outcome usable',async(store,database)=>{
  const journal=store.journal(scenario.name,sourceId,1),supplied=structuredClone(scenario.begin);let release,entered,operation,holder;
  const reached=new Promise(resolve=>entered=resolve),barrier=new Promise(resolve=>release=resolve);
  try{
   holder=navigator.locks.request('memoed-store:'+database,async()=>{entered();await barrier;});await deadline(reached);operation=journal.commit(0,supplied);
   supplied.state.spec.runId='foreign-run';supplied.state.source.id='foreign-source';release();await holder;check(await operation,'captured initial commit failed');
   check(canonical(await journal.load(scenario.name))===canonical(scenario.begin),'journal stored mutable caller state');check(!await journal.commit(0,scenario.begin),'old CAS unexpectedly accepted');
   check(await journal.commit(scenario.begin.state.revision,prepared),'next prepared CAS failed');check(await journal.claim(expected.id,prepared.state.revision),'next claim failed');
   const event=await store.execute(expected,{sourceId,generation:1,originalBytes:original});await journal.recordOutcome(expected,event);const loaded=await journal.loadOutcome(expected.id,expected.kind);return {...await finish(store,loaded),oldCASRejected:true};
  }finally{release?.();await holder;await operation?.catch(()=>{});}
 });
 return {passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length,cases:results};
}
