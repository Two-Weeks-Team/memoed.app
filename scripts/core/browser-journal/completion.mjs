/** A collector can consume this report only after the owned cleanup settles. */
export async function finishProof(report,cleanup) {
 try { await cleanup();return {...report,cleanup:'complete'}; }
 catch(error) { return {...report,status:'FAIL',cleanup:'failed',cleanupError:String(error)}; }
}
