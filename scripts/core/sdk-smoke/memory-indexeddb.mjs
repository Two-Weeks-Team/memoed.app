/** The IndexedDB subset the origin-local journal and companion store use, in
 * process, so CI node tests run those modules themselves (no added
 * dependency). Transactions run one at a time, requests fire asynchronously
 * in order, an unhandled request error or abort() rolls the transaction back,
 * and values are structured clones. A closed connection refuses transactions;
 * opening a higher version first sends `versionchange` to open connections,
 * reports `blocked` while any stays open and upgrades once all have closed.
 * As in IndexedDB, createObjectStore on an existing name throws
 * ConstraintError, and an exception in `upgradeneeded` aborts the upgrade:
 * the version and stores roll back and the open request fails.
 * `fault({database,store,op})` may return an error to fail one write. Web
 * Locks and WebCrypto are Node's own. This is not a real browser: the
 * actual-browser proof of the journal is scripts/core/browser-journal. */
export function memoryIndexedDB() {
 const databases=new Map(),keyOf=key=>JSON.stringify(key);let queue=Promise.resolve();
 const api={databases,fault:null,open};
 function transaction(data,names,mode){
  const ops=[];let finished=false,active=false,scheduled=false,release,snapshot;
  const finish=error=>{
   if(finished)return;finished=true;
   if(error&&snapshot)for(const [name,copy] of snapshot)data.stores.set(name,copy);
   if(error)tx.error=error;
   setTimeout(()=>{(error?tx.onabort:tx.oncomplete)?.();release?.();},0);
  };
  const pump=()=>{if(!scheduled&&active&&!finished){scheduled=true;setTimeout(step,0);}};
  function step(){
   scheduled=false;if(finished)return;
   const op=ops.shift();if(!op){finish(null);return;}
   try{op.req.result=op.run();op.req.onsuccess?.({target:op.req});}
   catch(error){
    op.req.error=error;let prevented=false;
    op.req.onerror?.({target:op.req,preventDefault(){prevented=true;},stopPropagation(){}});
    if(!prevented){finish(error);return;}
   }
   pump();
  }
  const request=run=>{const req={result:undefined,error:null,onsuccess:null,onerror:null};ops.push({req,run});pump();return req;};
  const write=()=>{if(mode!=='readwrite')throw new DOMException('read-only transaction','ReadOnlyError');};
  const store=name=>{
   if(!names.includes(name))throw new DOMException(name,'NotFoundError');
   const s=()=>data.stores.get(name);
   const put=(value,key,add)=>{
    write();const injected=api.fault?.({database:data.name,store:name,op:add?'add':'put'});if(injected)throw injected;
    const t=s();if(key===undefined)key=t.next++;
    if(add&&t.rows.has(keyOf(key)))throw new DOMException('key exists','ConstraintError');
    t.rows.set(keyOf(key),{key,value:structuredClone(value)});return key;
   };
   return {get:key=>request(()=>structuredClone(s().rows.get(keyOf(key))?.value)),
    put:(value,key)=>request(()=>put(value,key,false)),add:(value,key)=>request(()=>put(value,key,true)),
    index:index=>({getAll:key=>request(()=>{const path=s().indexes.get(index);
     return [...s().rows.values()].filter(r=>keyOf(path.map(k=>r.value[k]))===keyOf(key)).map(r=>structuredClone(r.value));})})};
  };
  const tx={error:null,oncomplete:null,onabort:null,onerror:null,objectStore:store,abort(){finish(new DOMException('aborted','AbortError'));}};
  queue=queue.then(()=>new Promise(resolve=>{
   release=resolve;if(finished){resolve();return;}
   snapshot=new Map(names.map(name=>{const t=data.stores.get(name);return [name,{...t,rows:new Map(t.rows)}];}));
   active=true;pump();
  }));
  return tx;
 }
 function open(name,version){
  const req={result:null,error:null,onsuccess:null,onerror:null,onupgradeneeded:null,onblocked:null};
  setTimeout(async()=>{
   if(!databases.has(name))databases.set(name,{name,version:0,stores:new Map(),connections:new Set(),closed:null});
   const data=databases.get(name);
   if(version>data.version&&data.connections.size){
    for(const connection of [...data.connections])connection.onversionchange?.({oldVersion:data.version,newVersion:version});
    if(data.connections.size){
     req.onblocked?.({oldVersion:data.version,newVersion:version});
     await new Promise(resolve=>{data.closed=()=>{if(!data.connections.size){data.closed=null;resolve();}};});
    }
   }
   const old=data.version;let closed=false;
   const connection={onversionchange:null,objectStoreNames:[...data.stores.keys()],
    close(){if(closed)return;closed=true;data.connections.delete(connection);data.closed?.();},
    createObjectStore(store,{autoIncrement=false}={}){
     if(data.stores.has(store))throw new DOMException('object store '+store+' exists','ConstraintError');
     const t={autoIncrement,next:1,rows:new Map(),indexes:new Map()};data.stores.set(store,t);return {createIndex(index,path){t.indexes.set(index,path);}};},
    transaction:(names,mode)=>{if(closed)throw new DOMException('connection is closed','InvalidStateError');return transaction(data,[].concat(names),mode);}};
   data.connections.add(connection);req.result=connection;
   if(version>old){
    const stores=new Map(data.stores);data.version=version;
    try{req.onupgradeneeded?.({oldVersion:old,newVersion:version});}
    catch(error){data.version=old;data.stores=stores;connection.close();req.result=null;req.error=error;req.onerror?.({target:req});return;}
   }
   req.onsuccess?.();
  },0);
  return req;
 }
 return api;
}
