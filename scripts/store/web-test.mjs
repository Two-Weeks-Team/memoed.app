// Real browser storage integration. A synthetic Source fixture is deliberately
// separate from OS capture, model inference and fresh server authority.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve, extname} from 'node:path';
import {createRequire} from 'node:module';
const require=createRequire(new URL('../../preview/package.json',import.meta.url));
const {chromium}=require('playwright');
const root=resolve(new URL('../..',import.meta.url).pathname);
const profile=await mkdtemp(resolve(tmpdir(),'memoed-store-browser-'));
const server=createServer(async(req,res)=>{
 try {
  const path=resolve(root,'.'+new URL(req.url,'http://localhost').pathname);
  if(!path.startsWith(root+'/'))throw Error('FOREIGN_PATH');
  const body=await readFile(path);
  res.setHeader('content-type',extname(path)==='.mjs'?'text/javascript':extname(path)==='.json'?'application/json':'text/html');res.end(body);
 }catch{res.writeHead(404);res.end();}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
let context;
try {
 context=await chromium.launchPersistentContext(profile,{headless:true,...(process.env.MEMOED_STORE_CHROME?{executablePath:process.env.MEMOED_STORE_CHROME}:{})});
 const page=await context.newPage();
 await page.goto(`http://127.0.0.1:${server.address().port}/scripts/store/web-tests.html`);
 const result=await page.evaluate(async()=>await globalThis.storeTests());
 assert.equal(result.failed,0,JSON.stringify(result,null,2));
 assert.ok(result.passed>=1,'empty suite');
 const browser=context.browser()?.version();
 const stages=[];
 for(const stage of ['seed','reopen','tamper','keyloss','seed-delete-ack','recover-delete-ack']){
  await context.close();
  context=await chromium.launchPersistentContext(profile,{headless:true,...(process.env.MEMOED_STORE_CHROME?{executablePath:process.env.MEMOED_STORE_CHROME}:{})});
  const fresh=await context.newPage();
  await fresh.goto(`http://127.0.0.1:${server.address().port}/scripts/store/web-tests.html`);
  stages.push({stage,result:await fresh.evaluate(async value=>globalThis.storeRestartStage(value),stage)});
 }
 console.log(JSON.stringify({browser,...result,restartedProcessStages:stages}));
} finally {
 await context?.close();await new Promise(r=>server.close(r));await rm(profile,{recursive:true,force:true});
}
