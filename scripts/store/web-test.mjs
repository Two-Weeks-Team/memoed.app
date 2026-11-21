// Real browser storage integration. A synthetic Source fixture is deliberately
// separate from OS capture, model inference and fresh server authority.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve, extname} from 'node:path';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
const require=createRequire(new URL('../../preview/package.json',import.meta.url));
const {chromium}=require('playwright');
const root=resolve(new URL('../..',import.meta.url).pathname);
const profile=await mkdtemp(resolve(tmpdir(),'memoed-store-browser-'));
const server=createServer(async(req,res)=>{
 try {
  const path=resolve(root,'.'+new URL(req.url,'http://localhost').pathname);
  if(!path.startsWith(root+'/'))throw Error('FOREIGN_PATH');
  const body=await readFile(path);
  const types={'.mjs':'text/javascript','.js':'text/javascript','.json':'application/json','.wasm':'application/wasm'};
  res.setHeader('content-type',types[extname(path)]??'text/html');res.end(body);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let context;
const coreCalls=[],coreBinary=resolve(root,'target/debug',process.platform==='win32'?'memoed-cli.exe':'memoed-cli');
try {
 context=await chromium.launchPersistentContext(profile,{headless:true,...(process.env.MEMOED_STORE_CHROME?{executablePath:process.env.MEMOED_STORE_CHROME}:{})});
 const page=await context.newPage();
 await page.exposeFunction('storeCoreRequest',request=>new Promise((resolveRequest,reject)=>{
  assert.equal(request.schemaVersion,1);assert.ok(['source_advance','source_prepare_effect'].includes(request.operation));
  const child=execFile(coreBinary,[],{timeout:5000,killSignal:'SIGKILL',maxBuffer:4*1024*1024},(error,stdout,stderr)=>{
   if(error)return reject(error);try{const response=JSON.parse(stdout);coreCalls.push({request,response,exitCode:0,stderr});resolveRequest(response);}catch(error){reject(error);}
  });
  child.stdin.on('error',()=>{}); // execFile reports process failure after close.
  child.stdin.end(JSON.stringify(request));
 }));
 await page.goto(`http://127.0.0.1:${server.address().port}/scripts/store/web-tests.html`);
 const initialization=await page.evaluate(async()=>{const m=await import('/scripts/store/web-initialization-cases.mjs');return m.initializationCases();});
 const authority=await page.evaluate(async()=>{const m=await import('/scripts/store/web-authority-cases.mjs');return m.authorityCases();});
 const inputOwnership=await page.evaluate(async()=>{const m=await import('/scripts/store/web-input-cases.mjs');return m.inputOwnershipCases();});
 const focused=process.env.MEMOED_STORE_INITIALIZATION_ONLY==='1';
 const sync=focused?null:await page.evaluate(async()=>{const m=await import('/scripts/store/web-sync-cases.mjs');return m.syncCases();});
 const search=focused?null:await page.evaluate(async()=>{
  const m=await import('/scripts/store/web-search-cases.mjs');
  return m.searchCases();
 });
 const contextAudio=focused?null:await page.evaluate(async()=>(await import('/scripts/store/web-context-cases.mjs')).contextAudioCases());
 const contextScreen=focused?null:await page.evaluate(async()=>(await import('/scripts/store/web-context-screen-cases.mjs')).contextScreenCases());
 const photoOriginal=focused?null:await page.evaluate(async()=>(await import('/scripts/store/web-photo-cases.mjs')).photoOriginalCases());
 const videoOriginal=focused?null:await page.evaluate(async()=>(await import('/scripts/store/web-video-cases.mjs')).videoOriginalCases());
 const contextEvent=focused?null:await page.evaluate(async()=>(await import('/scripts/store/web-context-event-cases.mjs')).contextEventCases());
 const result=focused?{passed:0,failed:0,checks:[]}:await page.evaluate(async()=>await globalThis.storeTests());
 if(!focused)assert.ok(result.passed>=1,'empty suite');
 const browser=context.browser()?.version();
 const stages=[];
 for(const stage of focused?[]:['seed','reopen','tamper','keyloss','seed-delete-ack','recover-delete-ack','seed-search','reopen-search']){
  await context.close();
  context=await chromium.launchPersistentContext(profile,{headless:true,...(process.env.MEMOED_STORE_CHROME?{executablePath:process.env.MEMOED_STORE_CHROME}:{})});
  const fresh=await context.newPage();
  await fresh.goto(`http://127.0.0.1:${server.address().port}/scripts/store/web-tests.html`);
  stages.push({stage,result:await fresh.evaluate(async value=>{
   if(value.endsWith('-search'))return (await import('/scripts/store/web-search-cases.mjs')).searchRestartStage(value);
   return globalThis.storeRestartStage(value);
  },stage)});
 }
 const initializationProcessStages=[];
 for(const stage of ['before-encryption','during-publication']){
  await context.close();context=await chromium.launchPersistentContext(profile,{headless:true,...(process.env.MEMOED_STORE_CHROME?{executablePath:process.env.MEMOED_STORE_CHROME}:{})});
  let fresh=await context.newPage();await fresh.goto(`http://127.0.0.1:${server.address().port}/scripts/store/web-tests.html`);
  await fresh.evaluate(async value=>{const m=await import('/scripts/store/web-initialization-cases.mjs');return m.startInitializationInterruption(value);},stage);
  await fresh.waitForFunction(()=>globalThis.initializationBoundary?.ready||globalThis.initializationBoundary?.error);
  const boundary=await fresh.evaluate(()=>globalThis.initializationBoundary);assert.equal(boundary.error,undefined,JSON.stringify(boundary));
  await context.close();context=await chromium.launchPersistentContext(profile,{headless:true,...(process.env.MEMOED_STORE_CHROME?{executablePath:process.env.MEMOED_STORE_CHROME}:{})});
  fresh=await context.newPage();await fresh.goto(`http://127.0.0.1:${server.address().port}/scripts/store/web-tests.html`);
  initializationProcessStages.push(await fresh.evaluate(async value=>{const m=await import('/scripts/store/web-initialization-cases.mjs');return m.finishInitializationInterruption(value);},stage));
 }
 const output={browser,...result,initialization,authority,inputOwnership,search,contextAudio,contextScreen,photoOriginal,videoOriginal,contextEvent,sync,coreExecution:{binarySha256:createHash('sha256').update(await readFile(coreBinary)).digest('hex'),calls:coreCalls},restartedProcessStages:stages,initializationProcessStages};console.log(JSON.stringify(output));
 if(sync)assert.equal(sync.failed,0,JSON.stringify(sync,null,2));
 if(search)assert.equal(search.failed,0,JSON.stringify(search,null,2));
 if(contextAudio)assert.equal(contextAudio.failed,0,JSON.stringify(contextAudio,null,2));
 if(contextScreen)assert.equal(contextScreen.failed,0,JSON.stringify(contextScreen,null,2));
 if(photoOriginal)assert.equal(photoOriginal.failed,0,JSON.stringify(photoOriginal,null,2));
 if(videoOriginal)assert.equal(videoOriginal.failed,0,JSON.stringify(videoOriginal,null,2));
 if(contextEvent)assert.equal(contextEvent.failed,0,JSON.stringify(contextEvent,null,2));
 assert.equal(inputOwnership.failed,0,JSON.stringify(output,null,2));
 assert.equal(authority.failed,0,JSON.stringify(output,null,2));
 assert.equal(result.failed,0,JSON.stringify(output,null,2));assert.equal(initialization.failed,0,JSON.stringify(output,null,2));assert.ok(initializationProcessStages.every(x=>x.passed),JSON.stringify(output,null,2));
} finally {
 await context?.close();await new Promise(r=>server.close(r));await rm(profile,{recursive:true,force:true});
}
