/** A collector can consume this report only after the owned cleanup settles. */
export async function finishProof(report,cleanup) {
 try { await cleanup();return {...report,cleanup:'complete'}; }
 catch(error) { return {...report,status:'FAIL',cleanup:'failed',cleanupError:String(error)}; }
}

export function deleteOwnedDatabase(database,timeoutMs=5000) {
 return new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('OWNED_DATABASE_CLEANUP_TIMEOUT')),timeoutMs);
  let request;
  try {request=indexedDB.deleteDatabase(database);}catch(error){clearTimeout(timer);reject(error);return;}
  request.onsuccess=()=>{clearTimeout(timer);resolve();};
  request.onerror=()=>{clearTimeout(timer);reject(request.error??new Error('OWNED_DATABASE_CLEANUP_FAILED'));};
  request.onblocked=()=>{clearTimeout(timer);reject(new Error('OWNED_DATABASE_CLEANUP_BLOCKED'));};
 });
}
