import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { enterJudge } from './judge-session.mjs';

const base = new URL(process.argv[2] ?? 'http://127.0.0.1:8789');
const output = process.argv[3];
const url = new URL('/demo/', base).href;
const cases = JSON.parse(readFileSync(new URL('./demo-search-cases.json', import.meta.url), 'utf8'));
const browser = await chromium.launch({channel:'chrome', headless:true});
const receipt = { browser: browser.version(), tasks: [], layouts: [] };

async function loadWorkspaceState(page) {
  return page.evaluate(async () => {
    const local = localStorage.getItem('memoed.web.workspace.v1');
    const database = await new Promise((resolve,reject) => {
      const opening = indexedDB.open('memoed-web-workspace-v1');
      opening.onsuccess = () => resolve(opening.result);
      opening.onerror = () => reject(opening.error);
    });
    try {
      const durable = await new Promise((resolve,reject) => {
        const row = database.transaction('state','readonly').objectStore('state').get('workspace');
        row.onsuccess = () => resolve(row.result);
        row.onerror = () => reject(row.error);
      });
      return {local,durable};
    } finally {
      database.close();
    }
  });
}

const heading = (page) => page.locator('#workspace').getByRole('heading',{name:'Coastal journeys',exact:true});
const sourceCard = (page,id) => page.locator(`[data-source-id="${id}"].source-card`);
const prepared = (page,id) => page.locator(`[data-preparation-source="${id}"]`);
const original = (page,id) => page.locator(`.original[data-source-id="${id}"]`);
const open = async (page,card,id,label,title) => {
  await card.getByRole('button',{name:label,exact:true}).click();
  await original(page,id).getByRole('heading',{name:title,exact:true}).waitFor();
  return original(page,id);
};
const find = async (page, query, scope = 'all') => {
  await page.getByLabel('Source type').selectOption(scope);
  await page.getByLabel('Search the collection').fill(query);
  await page.getByRole('button',{name:'Find evidence',exact:true}).click();
};

try {
  const contextA = await browser.newContext({viewport:{width:1280,height:900}});
  const contextB = await browser.newContext({viewport:{width:390,height:844},colorScheme:'dark'});
  await Promise.all([enterJudge(contextA, base), enterJudge(contextB, base)]);
  const privatePage = await contextA.newPage();
  await privatePage.goto(new URL('/workspace/',base).href);
  await privatePage.getByTestId('capture-note-btn').click();
  await privatePage.locator('#note-title-input').fill('Personal workspace sentinel');
  await privatePage.getByTestId('note-body-input').fill('Keep this personal browser record through the demo.');
  await privatePage.getByTestId('save-note-btn').click();
  await privatePage.getByTestId('rail-source-title').filter({hasText:'Personal workspace sentinel'}).waitFor();
  const beforePrivate = await loadWorkspaceState(privatePage);
  assert.match(beforePrivate.local, /Personal workspace sentinel/);
  assert.match(JSON.stringify(beforePrivate.durable), /Personal workspace sentinel/);

  const a = await contextA.newPage();
  const b = await contextB.newPage();
  const errors = [];
  a.on('pageerror',(error) => errors.push(error.message));
  b.on('pageerror',(error) => errors.push(error.message));
  await Promise.all([a.goto(url),b.goto(url)]);
  await a.getByRole('button',{name:'Start demo',exact:true}).click();
  await heading(a).waitFor();
  await b.getByText(/Current session ends in up to \d\d:\d\d/).waitFor();
  assert.equal(await b.locator('#workspace').isVisible(),false);
  assert.match(await a.locator('#remaining').innerText(),/^\d\d:\d\d remaining$/);
  const hard = await a.locator('#remaining').getAttribute('data-hard-ends-at');
  const corpusReply = await contextA.request.get(new URL('/demo/corpus.json',base).href);
  assert.ok(corpusReply.ok());
  const corpus = await corpusReply.json();
  receipt.seedRevision=corpus.seedRevision;
  const sources = new Map(corpus.sources.map((source)=>[source.id,source]));

  for (const task of cases) {
    await find(a,task.query,task.scope);
    const more = a.getByRole('button',{name:'Show more results',exact:true});
    while (await more.isVisible()) await more.click();
    const ids = await a.locator('.source-card').evaluateAll((cards)=>cards.map((card)=>card.dataset.sourceId));
    const sourcesOpened = [];
    if (!task.expected.length) assert.deepEqual(ids,[],task.query);
    for (const excluded of task.forbidden) assert.ok(!ids.includes(excluded),`${task.query}: ${excluded}`);
    for (const id of task.expected) {
      assert.ok(ids.includes(id),`${task.query} missing ${id}`);
      const panel = await open(a,sourceCard(a,id),id,'Open original',sources.get(id).title);
      const href = await panel.getByRole('link',{name:'Open saved file',exact:true}).getAttribute('href');
      assert.equal(href,sources.get(id).originalPath);
      const media = await contextA.request.get(new URL(href,base).href);
      assert.ok(media.ok(),href);
      const sha256=createHash('sha256').update(await media.body()).digest('hex');
      assert.equal(sha256,sources.get(id).sha256);
      if (sources.get(id).sourceRole==='publicReference') {
        assert.ok(await panel.getByRole('link',{name:'CC0 1.0',exact:true}).isVisible());
      }
      sourcesOpened.push({id,sha256});
    }
    receipt.tasks.push({query:task.query,scope:task.scope,matched:ids.length,forbidden:task.forbidden,originals:sourcesOpened});
  }

  const dawn = 'sample-carmel-dawn';
  const parking = 'sample-carmel-parking';
  const correction = 'Try the south end after the point, past the tide pools.';
  const uniqueBefore = await prepared(a,parking).innerText();
  const dawnView = await open(a,prepared(a,dawn),dawn,'View original',sources.get(dawn).title);
  await dawnView.getByRole('button',{name:'Correct',exact:true}).click();
  await dawnView.getByLabel('Correction').fill(correction);
  await dawnView.getByRole('button',{name:'Save correction',exact:true}).click();
  await prepared(a,dawn).getByText('Needs review',{exact:true}).waitFor();
  assert.equal(await prepared(a,parking).innerText(),uniqueBefore);
  const reopened = await open(a,prepared(a,dawn),dawn,'View original',sources.get(dawn).title);
  assert.equal((await reopened.locator('.original-text').innerText()).trim(),sources.get(dawn).excerpt);
  await prepared(a,dawn).getByRole('button',{name:'Review & update',exact:true}).click();
  assert.equal(await prepared(a,dawn).getByText('Needs review',{exact:true}).count(),0);
  assert.match(await prepared(a,dawn).innerText(),/past the tide pools/);
  assert.equal(await prepared(a,parking).innerText(),uniqueBefore);

  await a.getByRole('button',{name:'Add a note',exact:true}).click();
  await a.getByLabel('Note title').fill('Temporary session marker');
  await a.getByLabel('Note text').fill('Only this demo visit can see this note.');
  await a.getByRole('button',{name:'Save note',exact:true}).click();
  await a.getByRole('heading',{name:'Temporary session marker',exact:true}).waitFor();
  await a.reload();
  await heading(a).waitFor();
  assert.equal(await a.locator('#remaining').getAttribute('data-hard-ends-at'),hard);
  await a.getByRole('heading',{name:'Temporary session marker',exact:true}).waitFor();

  const oldPath = '**/demo/originals/sample-carmel-dawn.txt';
  let held;
  const noticed = new Promise((resolve)=>a.route(oldPath, (route)=>{ held=route; resolve(); }));
  await prepared(a,dawn).getByRole('button',{name:'View original',exact:true}).click();
  await noticed;
  await a.getByRole('button',{name:'End demo',exact:true}).click();
  await b.getByRole('button',{name:'Start demo',exact:true}).click({timeout:7000});
  await heading(b).waitFor();
  await held.continue();
  await a.unroute(oldPath);
  assert.equal(await a.locator('#workspace').textContent(),'');
  assert.equal(await a.evaluate(()=>Object.keys(sessionStorage).filter(key=>key.startsWith('memoed.demo.state.v1:')).length),0);
  assert.match(await prepared(b,dawn).innerText(),/Try the south end\./);
  assert.doesNotMatch(await prepared(b,dawn).innerText(),/tide pools|Needs review/);
  assert.match(await prepared(b,parking).innerText(),/real parking/);
  await find(b,'Temporary session marker','mine');
  await b.getByText('No matching evidence.',{exact:false}).waitFor();

  for (const [page,width] of [[a,1280],[b,390]]) {
    for (const theme of ['light','dark']) {
      await page.emulateMedia({colorScheme:theme});
      const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth);
      assert.equal(overflow,0);
      receipt.layouts.push({width,theme,overflow});
      if (output) await page.screenshot({path:join(output,`demo-${width}-${theme}.png`)});
    }
  }
  assert.deepEqual(await loadWorkspaceState(privatePage),beforePrivate);
  assert.deepEqual(errors,[]);
  await b.getByRole('button',{name:'End demo',exact:true}).click();
  await a.getByText('Available',{exact:true}).waitFor();
  Object.assign(receipt,{personalLocalStorageAndIdbUnchanged:true,reloadDeadlineUnchanged:true,
    onlyCorrectedChoiceChanged:true,oldResponseCannotReachNewSession:true,nextSessionClean:true});
  if (output) writeFileSync(join(output,'demo-browser.json'),JSON.stringify(receipt,null,2)+'\n');
  console.log(JSON.stringify({browser:receipt.browser,seedRevision:receipt.seedRevision,
    retrievals:receipt.tasks.length,originalsOpened:receipt.tasks.reduce((sum,task)=>sum+task.originals.length,0),
    layouts:receipt.layouts,reloadAndReset:true,personalStoragePreserved:true},null,2));
} finally {
  await browser.close();
}
