import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash, X509Certificate} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer as http} from 'node:http';
import {createServer as https} from 'node:https';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {chromium} from 'playwright';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const extension = join(root, 'apps/chrome/dist');
const companion = join(root, 'apps/companion/dist');
const quote = 'Check the parking sign before dawn.';
let changed = false;
function source(req, res) {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end('<!doctype html><title>Coastal reading</title><article>'
    + '<p id="north">North pier. ' + quote + ' Take the north stairs.</p>'
    + '<p id="south">South café. ' + (changed ? 'Look at the tide before leaving.' : quote) + ' Walk toward the south café.</p>'
    + '<form><textarea id="private">private form detail</textarea></form></article>');
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () =>
  resolve('127.0.0.1:' + server.address().port)));

function build(directory, variables) {
  return execFileSync(process.execPath, [join(root, 'apps', directory, 'build.mjs')], {
    env: {...process.env, ...variables}, cwd: root, encoding: 'utf8', timeout: 60_000,
  }).trim();
}

test('installed product extension on isolated Chrome and TLS companion', {timeout: 120_000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'memoed-chrome-product-'));
  const certificate = join(dir, 'cert.pem');
  const keyFile = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-out', certificate, '-keyout', keyFile], {stdio: 'ignore'});
  const cert = await readFile(certificate);
  const spki = createHash('sha256').update(new X509Certificate(cert).publicKey.export({type:'spki',format:'der'})).digest('base64');
  const clear = http(source);
  const secure = https({key: await readFile(keyFile), cert}, async (req, res) => {
    const type = {'/index.html':'text/html; charset=utf-8','/main.js':'text/javascript',
      '/cloud/index.html':'text/html; charset=utf-8','/cloud/main.js':'text/javascript'}[req.url];
    if (!type) {res.writeHead(404).end(); return;}
    res.setHeader('content-type', type);
    res.setHeader('cross-origin-opener-policy','unsafe-none');
    res.setHeader('content-security-policy', "frame-ancestors 'none'");
    res.end(await readFile(join(companion, req.url.slice(1))));
  });
  let context;
  const unexpected = [];
  try {
    const articleUrl = 'http://' + await listen(clear) + '/article';
    const companionUrl = 'https://' + await listen(secure) + '/index.html';
    t.diagnostic(build('chrome', {MEMOED_COMPANION_URL: companionUrl}));
    context = await chromium.launchPersistentContext(join(dir, 'profile'), {
      headless: true, channel: 'chromium', locale: 'en-US',
      ignoreDefaultArgs: ['--disable-extensions'],
      ...(process.env.MEMOED_CHROME_BINARY && {executablePath: process.env.MEMOED_CHROME_BINARY}),
      args: ['--disable-background-networking', '--no-proxy-server', '--enable-unsafe-extension-debugging',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--ignore-certificate-errors-spki-list=' + spki],
    });
    context.setDefaultTimeout(7000);
    await context.route(/^https?:/, route => {
      if (new URL(route.request().url()).hostname === '127.0.0.1') return route.continue();
      unexpected.push(route.request().url());
      return route.abort();
    });
    let article = context.pages()[0] ?? await context.newPage();
    await article.goto(articleUrl);
    const browserCdp = await context.browser().newBrowserCDPSession();
    const {id} = await browserCdp.send('Extensions.loadUnpacked', {path: extension});
    const panelUrl = 'chrome-extension://' + id + '/sidepanel.html';
    const panel = await context.newPage();
    panel.on('pageerror', error => t.diagnostic('Panel error: ' + error.message));
    await panel.goto(panelUrl);
    const worker = context.serviceWorkers().find(w => w.url().startsWith('chrome-extension://' + id))
      ?? await context.waitForEvent('serviceworker');
    await article.bringToFront();
    const waitText = async (page, selector, text) => {
      try {
        await page.waitForFunction(({selector, text}) => document.querySelector(selector)?.textContent.includes(text), {selector,text});
      } catch (cause) {
        throw new Error(`Expected ${selector} to contain ${text}. Page state: ${await page.locator('body').innerText()}`, {cause});
      }
    };
    const save = () => panel.locator('#save').click();
    async function activate(page) {
      const cdp = await context.newCDPSession(page);
      try {
        const {targetInfo} = await cdp.send('Target.getTargetInfo');
        const {targetInfos} = await browserCdp.send('Target.getTargets',{filter:[{type:'tab'}]});
        const tabTarget = targetInfos.find(target => target.targetId === targetInfo.parentId || target.url === page.url());
        assert.ok(tabTarget, JSON.stringify({targetInfo,targetInfos}));
        await browserCdp.send('Extensions.triggerAction',{id,targetId:tabTarget.targetId});
        await page.bringToFront();
        assert.ok((await worker.evaluate(() => chrome.tabs.query({active:true}))).some(tab => tab.url === page.url()),
          'The extension action must grant the current article URL');
      } finally {
        await cdp.detach();
      }
    }
    const select = async (where = '#south') => article.locator(where).evaluate((element, text) => {
      const node = element.firstChild;
      const start = node.textContent.indexOf(text);
      assertInPage(start >= 0);
      function assertInPage(ok) {if (!ok) throw Error('Synthetic article text missing');}
      const range = document.createRange();
      range.setStart(node,start);
      range.setEnd(node,start + text.length);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    }, quote);

    await t.test('installed MV3 has no passive access and does not save a selection by itself', async () => {
      const manifest = await worker.evaluate(() => chrome.runtime.getManifest());
      assert.equal(manifest.manifest_version,3);
      assert.equal(manifest.version,'0.1.0');
      assert.equal(manifest.content_scripts,undefined);
      assert.deepEqual(manifest.host_permissions ?? [],[]);
      await select();
      assert.equal(await panel.locator('#readings li').count(),0);
      await save();
      await waitText(panel,'#status','grant access');
    });

    await t.test('Chrome action grant allows a single explicit encrypted save and exact duplicate anchor', async () => {
      await activate(article);
      await select();
      await save();
      await waitText(panel,'#status','Saved to Memoed.');
      await waitText(panel,'#readings',quote);
      await save();
      await waitText(panel,'#status','Already saved');
      assert.equal(await panel.locator('#readings li').count(),1);
      await panel.locator('#readings').getByRole('button',{name:'Open original',exact:true}).click();
      await waitText(panel,'#status','Original passage highlighted.');
      assert.equal(await article.evaluate(() => {
        const highlight = CSS.highlights.get('memoed-original');
        return [...(highlight ?? [])][0]?.startContainer.parentElement.id;
      }), 'south');
      const clearStorage = await worker.evaluate(async () => ({local:await chrome.storage.local.get(),session:await chrome.storage.session.get()}));
      assert.equal(JSON.stringify(clearStorage).includes(quote),false);
      const protectedRows = await panel.evaluate(async () => {
        const db = await new Promise((resolve,reject) => {
          const request = indexedDB.open('memoed-chrome-sources-v1');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const rows = await new Promise((resolve,reject) => {
          const request = db.transaction('records').objectStore('records').getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        db.close();
        return rows.filter(row => row.kind === 'original' || row.kind === 'source').map(row => ({
          kind:row.kind,sealed:row.envelope?.ciphertext instanceof ArrayBuffer,serialized:JSON.stringify(row),
        }));
      });
      assert.deepEqual(protectedRows.map(row => row.kind).sort(),['original','source']);
      assert.ok(protectedRows.every(row => row.sealed && !row.serialized.includes(quote)));
    });

    await t.test('changed original declines the remaining duplicate and saved evidence remains', async () => {
      changed = true;
      await article.reload();
      await article.bringToFront();
      await panel.locator('#readings').getByRole('button',{name:'Open original',exact:true}).click();
      await waitText(panel,'#status','saved passage or its context changed');
      assert.equal(await panel.locator('#readings li blockquote').textContent(),quote);
      assert.equal(await article.evaluate(() => CSS.highlights.has('memoed-original')),false);
      await panel.reload();
      await waitText(panel,'#readings',quote);
    });

    await t.test('current page uses WASM reading evidence and excludes form data', async () => {
      await article.bringToFront();
      await panel.locator('#question').fill('parking');
      await panel.locator('#ask').click();
      await waitText(panel,'#matches',quote);
      await panel.locator('#question').fill('private form detail');
      await panel.locator('#ask').click();
      await waitText(panel,'#status','No exact reading match.');
      assert.equal(await panel.locator('#matches blockquote').count(),0);
    });

    await t.test('exact TLS companion opens with an opener, preserves Goal and returns an unavailable outcome', async () => {
      t.diagnostic(build('companion', {MEMOED_CHROME_EXTENSION_ID:id, MEMOED_LOCAL_FIREBASE_CONFIG:''}));
      await panel.getByRole('button',{name:'Ask about passage'}).click();
      await panel.locator('#question').fill('parking');
      await panel.locator('#ask').click();
      await waitText(panel,'#matches',quote);
      const goal = await panel.locator('#evidence').getAttribute('data-goal');
      const popupEvent = context.waitForEvent('page', {predicate: page => page !== panel && page !== article});
      await panel.locator('#companion').click();
      const popup = await popupEvent;
      await popup.waitForURL(companionUrl);
      await waitText(popup,'#reference',quote);
      assert.equal(await popup.evaluate(() => Boolean(opener) && isSecureContext),true);
      assert.equal(popup.url(),companionUrl);
      assert.equal(await popup.locator('#question').textContent(),'parking');
      assert.equal(await popup.locator('#continue').isEnabled(),true);
      t.diagnostic(JSON.stringify(await popup.evaluate(async () => {
        const model = window.LanguageModel;
        const availability = {};
        if (typeof model?.availability === 'function') {
          for (const locale of ['en','ko']) {
            const parts = [{type:'text',languages:[locale]}];
            try {availability[locale] = await model.availability({expectedInputs:parts,expectedOutputs:parts});}
            catch {availability[locale] = 'error';}
          }
        }
        return {secure:isSecureContext,hasModelApi:!!model,availability};
      })));
      await popup.locator('#continue').click();
      await waitText(panel,'#answer','On-device answer unavailable.');
      assert.equal(await panel.locator('#evidence').getAttribute('data-goal'),goal);
      await popup.close();
    });

    await t.test('a stopped Goal keeps evidence and suppresses late returns', async () => {
      await panel.locator('#question').fill('before');
      await panel.locator('#ask').click();
      await waitText(panel,'#matches',quote);
      const popupEvent = context.waitForEvent('page', {predicate: page => page !== panel && page !== article});
      await panel.locator('#companion').click();
      const popup = await popupEvent;
      await waitText(popup,'#reference',quote);
      await panel.locator('#stop').click();
      await waitText(panel,'#answer','Question stopped.');
      await waitText(popup,'#session','Question stopped.');
      await popup.locator('#continue').waitFor({state:'hidden'});
      assert.equal(await panel.locator('#answer').textContent(),'Question stopped.');
      assert.equal(await panel.locator('#matches blockquote').count(),1);
      await popup.close();
    });

    await t.test('a page with control characters delivers a readable Companion excerpt', async () => {
      const raw = 'control\u0007marker\u007f한국어\u0081문장\nSecond line';
      await article.evaluate(value => {
        const block = document.createElement('pre');
        block.id = 'control-fixture';
        block.textContent = value;
        document.querySelector('article').append(block);
      }, raw);
      try {
        await panel.locator('#current-page').click();
        await article.bringToFront();
        await panel.locator('#question').fill('control');
        await panel.locator('#ask').click();
        await panel.locator('#evidence').waitFor({state:'visible'});
        const popupEvent = context.waitForEvent('page', {predicate: page => page !== panel && page !== article});
        await panel.locator('#companion').click();
        const popup = await popupEvent;
        try {
          await waitText(popup,'#reference','control marker 한국어 문장\nSecond line');
          assert.equal(await article.locator('#control-fixture').textContent(),raw);
        } finally {
          await popup.close();
        }
      } finally {
        await article.locator('#control-fixture').evaluate(block => block.remove());
        await panel.getByRole('button',{name:'Ask about passage'}).click();
      }
    });

    await t.test('the real Firebase adapter and WASM return a checked reference with a synthetic local model', async () => {
      await panel.locator('#question').fill('parking');
      await panel.locator('#ask').click();
      await waitText(panel,'#matches',quote);
      await panel.locator('#evidence').waitFor({state:'visible'});
      const goal = await panel.locator('#evidence').getAttribute('data-goal');
      const config = join(dir,'synthetic-firebase.json');
      await writeFile(config, JSON.stringify({
        apiKey:'synthetic-only-no-provider', appId:'1:123456789:web:synthetic', projectId:'demo-memoed-browser',
      }));
      t.diagnostic(build('companion', {MEMOED_CHROME_EXTENSION_ID:id, MEMOED_LOCAL_FIREBASE_CONFIG:config}));
      await context.addInitScript(({url,sourceId}) => {
        if (location.href !== url) return;
        // Injected test double for the model and brand only. Firebase and WASM are the built product.
        Object.defineProperty(navigator, 'userAgentData', {value:{brands:[{brand:'Google Chrome',version:'159'}]}});
        const observed = window.__syntheticLocal = {prompt:0, connections:0};
        addEventListener('securitypolicyviolation', event => {
          if (event.effectiveDirective === 'connect-src') observed.connections++;
        });
        window.LanguageModel = class {
          static async availability() {return 'available';}
          static async create() {
            return {
              contextUsage:0, contextWindow:4096,
              async measureContextUsage() {return 15;},
              async prompt() {
                observed.prompt++;
                return JSON.stringify({type:'plan',steps:[{tool:'get_evidence',sources:[{originalId:sourceId,revision:1}]}]});
              },
              destroy() {},
            };
          }
        };
      }, {url:companionUrl,sourceId:'reading:' + goal});
      const popupEvent = context.waitForEvent('page', {predicate: page => page !== panel && page !== article});
      await panel.locator('#companion').click();
      const popup = await popupEvent;
      popup.on('pageerror', error => t.diagnostic('Companion error: ' + error.message));
      await waitText(popup,'#reference',quote);
      assert.deepEqual(await popup.evaluate(() => window.__syntheticLocal),{prompt:0,connections:0});
      assert.equal(await popup.evaluate(() => navigator.userAgentData.brands[0].brand),'Google Chrome');
      await panel.evaluate(origin => {
        addEventListener('message', event => {
          if (event.origin === origin && event.data?.type === 'result') window.__observedResult = event.data.result;
        });
      }, new URL(companionUrl).origin);
      await popup.locator('#continue').click();
      await panel.waitForFunction(() => window.__observedResult);
      assert.deepEqual(await panel.evaluate(() => window.__observedResult),
        {status:'answered', lines:['Reference with no confirmed visit: ' + quote]},
        JSON.stringify(await popup.evaluate(() => window.__syntheticLocal)));
      await waitText(panel,'#answer','Reference with no confirmed visit: ' + quote);
      assert.equal(await panel.locator('#evidence').getAttribute('data-goal'),goal);
      assert.deepEqual(await popup.evaluate(() => window.__syntheticLocal),{prompt:1,connections:0});
      await popup.close();
    });

    await t.test('the cloud page defaults to consent-gated PREFER and prepares the local model on a click without sending a question', async () => {
      const config = join(dir,'synthetic-firebase.json'), cloud = join(dir,'synthetic-cloud.json');
      await writeFile(cloud, JSON.stringify({authorityOrigin:'https://api.memoed.test',appCheckSiteKey:'synthetic-site-key-not-a-credential',
        policies:{plan:{id:'synthetic-plan',digest:'b'.repeat(64)},explain:{id:'synthetic-explain',digest:'c'.repeat(64)}}}));
      t.diagnostic(build('companion', {MEMOED_CHROME_EXTENSION_ID:id, MEMOED_LOCAL_FIREBASE_CONFIG:config, MEMOED_CLOUD_OPTIONS:cloud}));
      const url = new URL('/cloud/index.html', companionUrl).href;
      await context.addInitScript(url => {
        if (location.href !== url) return;
        const observed = window.__preparation = {creates:0,prompts:0,measurements:0,activated:false};
        let state = 'downloadable';
        window.LanguageModel = class {
          static async availability() {return observed.unavailable ? 'unavailable' : state;}
          static async create(options) {
            observed.creates++;
            observed.activated = navigator.userActivation.isActive;
            options.monitor?.({addEventListener(name, listener) {if (name === 'downloadprogress') listener({loaded:1});}});
            state = 'available';
            return {prompt() {observed.prompts++; throw Error('preparation must not generate');},
              measureContextUsage() {observed.measurements++; throw Error('preparation must not measure');},destroy() {}};
          }
        };
      }, url);
      const page = await context.newPage();
      await page.goto(url);
      assert.equal(await page.locator('#prefer-device').isChecked(),true);
      assert.equal(await page.locator('#consent').isChecked(),false);
      assert.equal(await page.locator('#send').isDisabled(),true);
      assert.deepEqual(await page.evaluate(() => window.__preparation),{creates:0,prompts:0,measurements:0,activated:false});
      await page.locator('#prepare-device').click();
      await waitText(page,'#device-model-state','is ready');
      assert.equal(await page.locator('#device-model-state').getAttribute('data-before'),'downloadable');
      assert.equal(await page.locator('#device-model-state').getAttribute('data-after'),'available');
      assert.deepEqual(await page.evaluate(() => window.__preparation),{creates:1,prompts:0,measurements:0,activated:true});
      assert.equal(await page.locator('#consent').isChecked(),false);
      assert.equal(await page.locator('#send').isDisabled(),true);
      assert.equal(await page.locator('#consent-text').evaluate(element => element.textContent.includes('count tokens')),true);
      await page.evaluate(() => {window.__preparation.unavailable = true;});
      await page.locator('#prepare-device').click();
      await waitText(page,'#device-model-state','No question was sent');
      assert.equal(await page.locator('#device-model-state').getAttribute('data-before'),'unavailable');
      assert.equal(await page.locator('#device-model-state').getAttribute('data-after'),null);
      await page.close();
    });

    await t.test('a closed original is reopened at its URL and needs a fresh tab grant for the anchor', async () => {
      changed = false;
      await article.close();
      const opened = context.waitForEvent('page', {predicate: page => page !== panel});
      await panel.locator('#readings').getByRole('button',{name:'Open original',exact:true}).click();
      article = await opened;
      await article.waitForURL(articleUrl);
      await waitText(panel,'#status','Original page opened.');
      assert.equal(await article.evaluate(() => CSS.highlights.has('memoed-original')),false);
      await activate(article);
      await panel.getByRole('button',{name:'Locate passage',exact:true}).click();
      await waitText(panel,'#status','Original passage highlighted.');
      assert.equal(await article.evaluate(() =>
        [...CSS.highlights.get('memoed-original')][0]?.startContainer.parentElement.id),'south');
    });

    await t.test('removal clears the saved reading after reload', async () => {
      await panel.getByRole('button',{name:'Remove',exact:true}).click();
      await waitText(panel,'#status','Reading removed.');
      await panel.locator('#empty').waitFor({state:'visible'});
      assert.equal(await panel.locator('#readings li').count(),0);
      await panel.reload();
      await panel.locator('#empty').waitFor({state:'visible'});
    });

    assert.deepEqual(unexpected,[]);
    t.diagnostic(JSON.stringify({browser:(await browserCdp.send('Browser.getVersion')).product,
      brands:await article.evaluate(() => navigator.userAgentData?.brands), externalPageRequests:unexpected.length}));
  } finally {
    await context?.close();
    for (const server of [clear,secure]) if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir,{recursive:true,force:true});
  }
});
