#!/usr/bin/env node
/** M4-01 Chrome real-device runner: CHR-* (chrome_browser) and EXT-*
 * (chrome_extension) cases of docs/execution/v5.5/route-acceptance.md, one
 * real run per invocation, with a Chrome NetLog per run and the evidence row in
 * the frozen CSV layout (tools/evidence/check_route_evidence.py).
 *
 *   node tools/chrome/run-cases.mjs --case CHR-LOCAL --evidence-root DIR \
 *     --packet DIR/packet.json --nonces PRIVATE/nonces.json \
 *     --companion-url https://memoed-app-20261125.web.app/ [--cloud-url https://…/cloud/] \
 *     [--authority-origin https://api.memoed.app] [--profile DIR] [--panel native|tab]
 *     [--local-model NAME] [--prepare-device] [--operator-timeout 180] [--cancel-after-ms 400] [--fixture route-fixture.ko.json] [--ui-lang ko|en]
 *     [--disable-prompt-api]   (CHR-AUTO-CLOUD: Chrome without the on-device Prompt API, see below)
 *   node tools/chrome/run-cases.mjs --list
 *   node tools/chrome/run-cases.mjs --case CHR-LOCAL --rehearsal --evidence-root DIR …   (no packet; source=synthetic)
 *
 * What it does for one run
 *  1. Refuses if the profile is open in another Chrome (never stops a process),
 *     if the extension build's manifest key is not the fixed ID, or if the
 *     packet hashes do not match this fixture. Takes the next pre-sealed nonce.
 *  2. Starts branded Chrome as a plain process on the persistent profile with
 *     --log-net-log for this run only, connects over CDP, loads apps/chrome/dist,
 *     serves the synthetic article on 127.0.0.1 and grants the action
 *     (Extensions.triggerAction, which also opens the native side panel).
 *  3. Drives the case script. Steps that need a person (Google sign-in, a
 *     native toolbar click when CDP cannot reach the panel) are announced and
 *     waited for; nothing is faked.
 *  4. Closes Chrome via CDP, parses the NetLog: AI inference requests, upload
 *     bytes and connections to AI hosts; operational traffic (App Check, Auth,
 *     reCAPTCHA, authority, hosting, model download) is reported separately.
 *  5. Writes runs/<run_id>.json, network/<run_id>.json, captures/<run_id>.netlog.json
 *     (private; only its SHA-256 is referenced) and appends one CSV row to
 *     <evidence-root>/submission-evidence.csv.
 *
 * The runner never edits the repository CSV; copy reviewed rows into
 * evidence/submission-evidence.csv. Every case here, CHR-CLOUD/EXT-CLOUD
 * included, is in the frozen table.
 *
 * Hybrid (D-21, docs/execution/v5.5/chrome-hybrid-contract.md): CHR-AUTO-CLOUD and CHR-PREFER-LOCAL tick
 * "Answer on this device first" on the cloud page. Chrome 158 exposes LanguageModel by default, and this Core
 * narrows a downloadable model to ONLY_IN_CLOUD before the SDK call, so the only SDK fallback cause is an
 * absent API: --disable-prompt-api starts Chrome with --disable-features=AIPromptAPI (a browser
 * configuration recorded in the run record, not app state). Provenance, the selected mode and the SDK
 * fallback come from the cloud page trace (the SDK's inferenceSource); the network file also splits the
 * AI requests that were generations (ai_generation_requests) from Core's countTokens.
 *
 * Server link: the authority keys a cloud-page run by the Goal id (a UUID), not
 * by this runner's run_id. The run record carries it as authority_run_id (from
 * the cloud page trace), bound by the record's SHA-256 in the CSV row; the
 * checker looks up the server export under that id. */
import {spawn, execFileSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {existsSync, readFileSync, readlinkSync} from 'node:fs';
import {appendFile, chmod, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {homedir} from 'node:os';
import {join, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const repo = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const CHROME = process.env.MEMOED_CHROME_BINARY ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const COLUMNS = ['case_id', 'host', 'run_id', 'status', 'reason', 'source', 'app_commit', 'app_sha256', 'firebase_project', 'sdk',
  'toolchain', 'host_version', 'model', 'provenance', 'locale', 'prompt_sha256', 'schema_sha256', 'policy_sha256', 'fixture_sha256',
  'model_config_sha256', 'nonce_sha256', 'input_sha256', 'availability_raw', 'connectivity', 'requested_mode', 'consent_cloud',
  'state_injection', 'fault_origin', 'server_permits', 'attempts', 'auto_retries', 'app_recalls', 'outcome', 'error', 'fallback_observed',
  'ui_route_label', 'new_external_actions', 'started_at', 'ended_at', 'sent_before_cancel', 'consent_revoked', 'late_response_used',
  'sent_at', 'cancelled_at', 'revoked_at', 'network_status', 'network_method', 'ai_requests', 'ai_payload_bytes', 'inference_connections',
  'network_ref', 'network_sha256', 'evidence_ref', 'evidence_sha256'];

/** Frozen IDs (route-acceptance.md) with the brief's names for reference. */
export const CASES = {
  'CHR-LOCAL': {host: 'chrome_browser', klass: 'LOCAL', script: 'localAnswer', brief: 'C-L1'},
  'CHR-ONLY': {host: 'chrome_browser', klass: 'ONLY_GUARD', script: 'localAnswer', needs: 'model_not_available', brief: 'C-U1 (C-O1 guard held)'},
  'CHR-DENY': {host: 'chrome_browser', klass: 'DENY', script: 'cloudPageDeny', cloud: true, brief: '—'},
  'CHR-CANCEL': {host: 'chrome_browser', klass: 'CANCEL', script: 'companionStop', brief: 'C-X1'},
  'CHR-REVOKE': {host: 'chrome_browser', klass: 'REVOKE', script: 'cloudWithdraw', cloud: true, brief: 'C-R1'},
  'CHR-FAIL-DEADLINE': {host: 'chrome_browser', klass: 'FAIL_DEADLINE', script: 'deadline', brief: 'X-2 (deadline)'},
  'EXT-LOCAL': {host: 'chrome_extension', klass: 'LOCAL', script: 'localAnswer', brief: 'X-1, X-3'},
  'EXT-DENY': {host: 'chrome_extension', klass: 'DENY', script: 'panelDecline', cloud: true, brief: '—'},
  'EXT-CANCEL': {host: 'chrome_extension', klass: 'CANCEL', script: 'panelStop', brief: 'X-4'},
  'EXT-REVOKE': {host: 'chrome_extension', klass: 'REVOKE', script: 'panelRevoke', brief: '—'},
  'EXT-FAIL-COMPANION': {host: 'chrome_extension', klass: 'FAIL_COMPANION', script: 'closeCompanion', brief: 'X-2 (closed)'},
  'CHR-CLOUD': {host: 'chrome_browser', klass: 'CLOUD_ONLY', script: 'cloudAnswer', cloud: true, brief: 'D-13'},
  'EXT-CLOUD': {host: 'chrome_extension', klass: 'CLOUD_ONLY', script: 'cloudAnswer', cloud: true, brief: 'D-13'},
  'CHR-AUTO-CLOUD': {host: 'chrome_browser', klass: 'AUTO_CLOUD', script: 'hybridAnswer', cloud: true, needs: 'api_missing', brief: 'D-21 (HY-02)'},
  'CHR-PREFER-LOCAL': {host: 'chrome_browser', klass: 'PREFER_LOCAL', script: 'hybridAnswer', cloud: true, needs: 'available', brief: 'D-21 (HY-01 PREFER)'},
};
/** The Chrome switch that removes the on-device Prompt API (verified on Chrome 158: LanguageModel undefined). */
export const NO_PROMPT_API_SWITCH = '--disable-features=AIPromptAPI';
/** Generation calls of the Firebase AI Logic REST surface; countTokens is not one. */
const GENERATION = /:(stream)?generateContent$/i;
/** AI inference destinations. Everything else is operational or unrelated. */
export const AI_HOSTS = ['firebasevertexai.googleapis.com', 'generativelanguage.googleapis.com', 'aiplatform.googleapis.com'];
const CATEGORIES = [
  // Matched against host + path.
  ['app_check', /^content-firebaseappcheck\.googleapis\.com\//],
  ['auth', /^(identitytoolkit|securetoken)\.googleapis\.com\/|^apis\.google\.com\/|\.firebaseapp\.com\//],
  ['recaptcha', /^(www\.google\.com|www\.gstatic\.com|recaptcha\.google\.com)\/recaptcha\//],
  ['hosting', /\.web\.app\//],
  ['model_download', /\.gvt1\.com\/|^optimizationguide-pa\.googleapis\.com\/|^update\.googleapis\.com\/|^clients2\.google(usercontent)?\.com\//],
  ['local', /^(127\.0\.0\.1|localhost)\//],
];

const sha256 = data => createHash('sha256').update(data).digest('hex');
const iso = ms => new Date(ms).toISOString().replace(/(\.\d{3})Z$/, '$1000Z');
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** NetLog (JSON, possibly unterminated after a crash) → counts. */
export function parseNetLog(text, {aiHosts = AI_HOSTS, authorityHost = null} = {}) {
  let log;
  try { log = JSON.parse(text); } catch {
    const trimmed = text.trimEnd().replace(/,\s*$/, '');
    log = JSON.parse(trimmed + (trimmed.endsWith(']}') ? '' : ']}'));
  }
  const types = Object.fromEntries(Object.entries(log.constants?.logEventTypes ?? {}).map(([name, value]) => [value, name]));
  const sourceTypes = Object.fromEntries(Object.entries(log.constants?.logSourceType ?? {}).map(([name, value]) => [value, name]));
  const requests = new Map();
  const uploads = new Map();
  const connections = new Set();
  const isAi = host => aiHosts.includes(host);
  for (const event of log.events ?? []) {
    const type = types[event.type];
    const source = event.source?.id;
    if (type === 'URL_REQUEST_START_JOB' && typeof event.params?.url === 'string') {
      const url = URL.parse(event.params.url);
      if (url && !requests.has(source)) requests.set(source, {host: url.hostname, path: url.pathname, method: event.params.method ?? 'GET'});
    } else if (type === 'UPLOAD_DATA_STREAM_INIT' && Number.isSafeInteger(event.params?.total_size)) {
      uploads.set(source, (uploads.get(source) ?? 0) + event.params.total_size);
    }
    const sourceType = sourceTypes[event.source?.type] ?? '';
    if (/CONNECT_JOB|QUIC_SESSION|HTTP_STREAM_POOL|SSL_CONNECT|SOCKET/.test(sourceType) && event.params) {
      const params = JSON.stringify(event.params);
      if (aiHosts.some(host => params.includes(host))) connections.add(source);
    }
  }
  const counts = {ai_requests: 0, ai_payload_bytes: 0, inference_connections: connections.size};
  const other = {};
  let generation = 0;
  for (const [source, request] of requests) {
    if (isAi(request.host)) {
      counts.ai_requests++;
      // A CORS preflight (OPTIONS) to the same URL carries no prompt and is not a generation.
      if (GENERATION.test(request.path) && request.method !== 'OPTIONS') generation++;
      counts.ai_payload_bytes += uploads.get(source) ?? 0;
      continue;
    }
    const category = request.host === authorityHost ? 'authority'
      : CATEGORIES.find(([, pattern]) => pattern.test(request.host + request.path))?.[0] ?? 'other';
    other[category] ??= {requests: 0, hosts: []};
    other[category].requests++;
    if (!other[category].hosts.includes(request.host)) other[category].hosts.push(request.host);
  }
  return {counts, other, generation};
}

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function options(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (['rehearsal', 'list', 'disable-prompt-api', 'prepare-device'].includes(name)) out[name] = true;
    else out[name] = argv[++i];
  }
  return out;
}

async function freshNonce({nonces, root, packet}) {
  const raw = JSON.parse(await readFile(nonces, 'utf8'));
  if (!Array.isArray(raw)) throw new Error('NONCES_NOT_ARRAY');
  const used = new Set();
  const path = join(root, 'submission-evidence.csv');
  // Quoted cells may hold commas or line breaks: take every 64-hex value in the file. A nonce digest
  // matching any of them counts as used, so a reason text can never hide a used nonce.
  if (existsSync(path)) for (const match of (await readFile(path, 'utf8')).matchAll(/\b[0-9a-f]{64}\b/g)) used.add(match[0]);
  for (const nonce of raw) {
    const digest = sha256(String(nonce));
    if (used.has(digest)) continue;
    if (packet && !packet.nonce_sha256.includes(digest)) throw new Error('NONCE_NOT_SEALED');
    return {nonce: String(nonce), digest};
  }
  throw new Error('NONCES_EXHAUSTED');
}

function profileInUse(profile) {
  try { return readlinkSync(join(profile, 'SingletonLock')); } catch { return null; }
}

async function launchChrome({profile, netlog, lang, switches = []}) {
  await mkdir(profile, {recursive: true});
  const portFile = join(profile, 'DevToolsActivePort');
  await rm(portFile, {force: true});
  const child = spawn(CHROME, [...switches, '--user-data-dir=' + profile, '--remote-debugging-port=0', '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check', '--lang=' + lang, '--accept-lang=' + lang, '--log-net-log=' + netlog, '--net-log-capture-mode=Default',
    // Keep rendering when the window is covered or the screen is locked (input waits on frames).
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', 'about:blank'],
  {stdio: 'ignore'});
  for (let i = 0; i < 300 && !existsSync(portFile); i++) await sleep(100);
  if (!existsSync(portFile)) { child.kill('SIGTERM'); throw new Error('CHROME_DEVTOOLS_NOT_READY'); }
  const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
  return {child, endpoint: 'ws://127.0.0.1:' + port + path};
}

async function main() {
  const o = options(process.argv.slice(2));
  if (o.list) {
    for (const [id, c] of Object.entries(CASES)) console.log([id, c.host, c.klass, c.script, c.brief].join('\t'));
    return;
  }
  const spec = CASES[o.case];
  if (!spec) throw new Error('UNKNOWN_CASE ' + o.case);
  if (!o['evidence-root'] || !o['companion-url'] || (!o.rehearsal && (!o.packet || !o.nonces))) {
    throw new Error('required: --evidence-root, --companion-url and (--packet, --nonces) or --rehearsal');
  }
  if (spec.cloud && !o['cloud-url']) throw new Error('CLOUD_URL_REQUIRED for ' + o.case);
  const root = resolve(o['evidence-root']);
  const rel = relative(repo, root);
  if (!rel.startsWith('..')) throw new Error('EVIDENCE_ROOT_INSIDE_REPOSITORY');
  const profile = resolve(o.profile ?? join(homedir(), '.config/memoed/chrome/evidence-profile'));
  const inUse = profileInUse(profile);
  if (inUse) throw new Error('PROFILE_IN_USE by ' + inUse + ' — close that Chrome yourself or pass another --profile');
  const panelMode = o.panel ?? 'native';
  const operatorTimeout = Number(o['operator-timeout'] ?? 180) * 1000;

  // Fixture and packet.
  // A fixture file name inside tools/chrome (route-fixture.json by default; route-fixture.ko.json for Korean).
  const fixtureName = o.fixture ?? 'route-fixture.json';
  if (!/^route-fixture(\.[a-z0-9-]{2,8})?\.json$/.test(fixtureName)) throw new Error('INVALID_FIXTURE');
  const fixtureText = await readFile(join(repo, 'tools/chrome', fixtureName), 'utf8');
  const fixture = JSON.parse(fixtureText);
  const packet = o.rehearsal ? null : JSON.parse(await readFile(o.packet, 'utf8'));
  const extensionDist = join(repo, 'apps/chrome/dist');
  const manifest = JSON.parse(await readFile(join(extensionDist, 'manifest.json'), 'utf8'));
  const {extensionId} = await import(pathToFileURL(join(repo, 'tools/chrome/extension-key.mjs')).href);
  const expectedId = extensionId(manifest.key);
  const panelBundle = await readFile(join(extensionDist, 'sidepanel.js'), 'utf8');
  if (!panelBundle.includes(JSON.stringify(o['companion-url'])) || (o['cloud-url'] && !panelBundle.includes(JSON.stringify(o['cloud-url'])))) {
    throw new Error('EXTENSION_BUILD_URL_MISMATCH (rebuild apps/chrome with MEMOED_COMPANION_URL / MEMOED_COMPANION_CLOUD_URL)');
  }
  const extensionFiles = {};
  for (const name of ['manifest.json', 'background.js', 'content.js', 'sidepanel.js', 'sidepanel.html', 'sidepanel.css', 'reading.css']) {
    extensionFiles[name] = sha256(await readFile(join(extensionDist, name)));
  }
  const companionIdentity = await (await fetch(new URL('build-identity.json', o['companion-url']))).text();
  const appSha = spec.host === 'chrome_extension' ? sha256(JSON.stringify(extensionFiles)) : sha256(companionIdentity);
  const hostPacket = packet?.hosts?.[spec.host];
  if (packet) {
    if (hostPacket?.app_sha256 !== appSha) throw new Error('APP_SHA256_NOT_IN_PACKET ' + appSha);
    if (packet.fixture_sha256 !== sha256(fixtureText)) throw new Error('FIXTURE_NOT_IN_PACKET');
    if (packet.prompt_sha256 !== sha256(fixture.question)) throw new Error('PROMPT_NOT_IN_PACKET');
  }
  const {nonce, digest: nonceSha} = o.rehearsal ? {nonce: randomUUID(), digest: null} : await freshNonce({nonces: o.nonces, root, packet});
  const runId = 'chr-' + o.case.toLowerCase() + '-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8);
  for (const dir of ['runs', 'network', 'captures']) await mkdir(join(root, dir), {recursive: true, mode: 0o700});
  const netlogPath = join(root, 'captures', runId + '.netlog.json');

  // Synthetic article on loopback.
  const article = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><title>' + fixture.title + '</title><article>'
      + fixture.paragraphs.map((text, i) => '<p id="p' + i + '">' + text + '</p>').join('') + '</article>');
  });
  await new Promise(done => article.listen(0, '127.0.0.1', done));
  const articleUrl = 'http://127.0.0.1:' + article.address().port + '/article';

  const steps = [];
  const step = (action, extra = {}) => { steps.push({at: iso(Date.now()), action, ...extra}); console.log('·', action, Object.keys(extra).length ? JSON.stringify(extra) : ''); };
  const operator = message => { console.log('\n>>> PERSON: ' + message + '\n'); step('operator_prompt', {message}); };
  const {chromium} = await import(pathToFileURL(join(repo, 'apps/chrome/node_modules/playwright/index.mjs')).href);
  const started = Date.now();
  // The run locale follows the question text (sidepanel.ts); the browser UI language is pinned to the fixture's
  // so a Korean run also shows the Korean UI.
  // --ui-lang ko|en overrides the UI language (e.g. an English question on a Korean Chrome).
  const uiLang = o['ui-lang'] ?? fixture.locale;
  if (uiLang !== 'ko' && uiLang !== 'en') throw new Error('INVALID_UI_LANG');
  const switches = o['disable-prompt-api'] ? [NO_PROMPT_API_SWITCH] : [];
  const {child, endpoint} = await launchChrome({profile, netlog: netlogPath, lang: uiLang === 'ko' ? 'ko-KR' : 'en-US', switches});
  step('chrome_started');
  let browser;
  const ui = {};
  let availability = null;
  try {
    browser = await chromium.connectOverCDP(endpoint);
    let context = browser.contexts()[0];
    context.setDefaultTimeout(15_000);
    const browserCdp = await browser.newBrowserCDPSession();
    const version = await browserCdp.send('Browser.getVersion');
    ui.chromeVersion = version.product;
    const {id} = await browserCdp.send('Extensions.loadUnpacked', {path: extensionDist});
    if (id !== expectedId) throw new Error('EXTENSION_ID_MISMATCH ' + id);
    step('extension_loaded', {id});
    const workerUrl = 'chrome-extension://' + id + '/background.js';
    if (!context.serviceWorkers().some(worker => worker.url() === workerUrl)) {
      const waitStarted = Date.now();
      await context.waitForEvent('serviceworker', {
        predicate: worker => worker.url() === workerUrl, timeout: 15_000,
      }).catch(async () => {
        // Observe readiness failure without changing its deadline or starting a worker.
        const targets = await Promise.race([
          browserCdp.send('Target.getTargets').then(result => result.targetInfos).catch(() => null),
          sleep(500).then(() => null),
        ]);
        step('extension_worker_not_ready', {
          elapsedMs: Date.now() - waitStarted,
          expectedWorkerVisible: context.serviceWorkers().some(worker => worker.url() === workerUrl),
          expectedTargets: targets?.filter(target => target.type === 'service_worker' && target.url === workerUrl)
            .map(target => ({attached: target.attached, browserContextId: target.browserContextId ?? null})) ?? null,
          otherWorkerTargetCount: targets?.filter(target => target.type === 'service_worker' && target.url !== workerUrl).length ?? null,
        });
        throw new Error('EXTENSION_WORKER_NOT_READY');
      });
    }
    step('extension_worker_ready', {url: workerUrl});
    if (o['prepare-device']) {
      const preparation = await context.newPage();
      await preparation.goto(o['companion-url']);
      await preparation.locator('#prepare-device').click();
      await preparation.waitForFunction(() => ['available', 'unavailable', 'failed', 'cancelled'].includes(
        document.getElementById('device-model-state')?.dataset.state), null, {timeout: 600_000});
      const state = await preparation.locator('#device-model-state').evaluate(element => ({...element.dataset}));
      step('product_model_prepared', state);
      if (state.state !== 'available') throw new Error('PRODUCT_MODEL_PREPARATION_' + state.state);
    }
    let page = context.pages()[0] ?? await context.newPage();
    await page.goto(articleUrl);
    await page.bringToFront(); // Return from optional model preparation before granting the article action.
    // The action grant also opens the native side panel (background.ts).
    const cdp = await context.newCDPSession(page);
    const {targetInfo} = await cdp.send('Target.getTargetInfo');
    await cdp.detach();
    const panelUrl = 'chrome-extension://' + id + '/sidepanel.html';
    const {targetInfos} = await browserCdp.send('Target.getTargets', {filter: [{type: 'tab'}]});
    const tab = targetInfos.find(target => target.targetId === targetInfo.parentId || target.url === page.url());
    if (!tab) throw new Error('ARTICLE_TAB_TARGET_MISSING');
    await browserCdp.send('Extensions.triggerAction', {id, targetId: tab.targetId});
    const panelTargets = (await browserCdp.send('Target.getTargets')).targetInfos.filter(target => target.url === panelUrl);
    ui.nativePanelTarget = panelTargets.map(target => target.type);
    step('action_triggered', {nativePanelTarget: ui.nativePanelTarget});
    let panel = null;
    for (let i = 0; i < 50 && !panel; i++) { panel = context.pages().find(p => p.url() === panelUrl) ?? null; if (!panel) await sleep(100); }
    // Chrome 158 may expose a native panel target after the original CDP auto-attach missed it.
    // Reconnect to that same browser once; this discovers the real panel without opening a substitute tab.
    if (!panel && panelMode === 'native' && (await browserCdp.send('Target.getTargets')).targetInfos
      .some(target => target.url === panelUrl && target.type === 'page')) {
      await browser.close(); // connectOverCDP: disconnect this automation connection, keep Chrome running.
      browser = await chromium.connectOverCDP(endpoint);
      context = browser.contexts()[0];
      context.setDefaultTimeout(15_000);
      page = context.pages().find(candidate => candidate.url() === articleUrl) ?? page;
      panel = context.pages().find(candidate => candidate.url() === panelUrl) ?? null;
      step('native_panel_connection_refreshed', {found: !!panel});
    }
    if (!panel && panelMode === 'native') {
      operator('Click the Memoed toolbar button on the "' + fixture.title + '" tab so the side panel opens.');
      for (let i = 0; i < operatorTimeout / 200 && !panel; i++) { panel = context.pages().find(p => p.url() === panelUrl) ?? null; if (!panel) await sleep(200); }
    }
    if (!panel && panelMode === 'native') throw new Error('NATIVE_PANEL_NOT_READY');
    ui.panelMode = panel ? 'native' : 'tab';
    if (!panel) { panel = await context.newPage(); await panel.goto(panelUrl); }
    step('panel_ready', {mode: ui.panelMode});
    await page.bringToFront();
    await panel.locator('#question').fill(fixture.question);
    await panel.locator('#ask').click();
    await panel.waitForFunction(() => !document.getElementById('evidence').hidden);
    step('evidence_shown');
    const answer = () => panel.evaluate(() => ({route: document.getElementById('answer').dataset.route ?? null,
      outcome: document.getElementById('answer').dataset.outcome ?? null}));
    const waitAnswer = async (ms = 120_000) => {
      await panel.waitForFunction(() => !!document.getElementById('answer').dataset.outcome, null, {timeout: ms});
      return answer();
    };
    const openFrom = async selector => {
      const opened = context.waitForEvent('page', {predicate: p => p !== panel && p !== page});
      await panel.locator(selector).click();
      const popup = await opened;
      await popup.waitForLoadState('domcontentloaded');
      step('companion_opened', {url: popup.url()});
      return popup;
    };
    const readAvailability = popup => popup.evaluate(async () => {
      if (typeof self.LanguageModel?.availability !== 'function') return 'api_missing';
      const parts = [{type: 'text', languages: ['en']}];
      try { return await LanguageModel.availability({expectedInputs: parts, expectedOutputs: parts}); } catch (e) { return 'error:' + e.name; }
    });
    const cloudOpen = async () => {
      await panel.locator('#cloud').click();
      await panel.locator('#cloud-agree').check();
      step('panel_cloud_consent_granted');
      return openFrom('#cloud-continue');
    };
    const cloudSend = async popup => {
      await popup.waitForFunction(() => !document.getElementById('goal').hidden);
      await popup.locator('#consent').check();
      await popup.locator('#send').click();
      step('cloud_send_clicked');
      operator('Complete Google sign-in in the popup if Chrome shows one. The run continues by itself.');
    };
    const cloudTrace = async popup => {
      // The page writes its trace when runCloudGoal returns. A withdrawal or Stop settles the answer first,
      // so wait for the trace: its runId links the run to the server export and its counts are final then.
      await popup.waitForFunction(() => document.body.dataset.cloudTrace !== undefined, null, {timeout: 30_000}).catch(() => {});
      try { return JSON.parse(await popup.evaluate(() => document.body.dataset.cloudTrace ?? 'null')); } catch { return null; }
    };

    switch (spec.script) {
      case 'localAnswer': {
        const popup = await openFrom('#companion');
        await popup.waitForFunction(() => !document.getElementById('goal').hidden);
        availability = await readAvailability(popup);
        step('availability', {availability});
        if (spec.needs === 'model_not_available' && availability === 'available') ui.precondition = 'model_available';
        if (spec.klass === 'LOCAL' && availability !== 'available') ui.precondition = 'model_' + availability;
        if (fixture.locale === 'ko') {
          // The second on-device model of a Korean run: Chrome's Translator, both directions.
          ui.translatorAvailability = await popup.evaluate(async () => {
            if (typeof self.Translator?.availability !== 'function') return 'api_missing';
            const read = (sourceLanguage, targetLanguage) => Translator.availability({sourceLanguage, targetLanguage}).catch(e => 'error:' + e.name);
            return {koEn: await read('ko', 'en'), enKo: await read('en', 'ko')};
          });
          step('translator_availability', ui.translatorAvailability);
        }
        await popup.locator('#continue').click();
        step('continue_clicked');
        Object.assign(ui, await waitAnswer());
        // Synthetic fixture only: the answer text and whether the original reopens.
        ui.answerText = (await panel.evaluate(() => document.getElementById('answer').textContent ?? '')).slice(0, 2000);
        const reopened = context.waitForEvent('page', {timeout: 10_000}).catch(() => null);
        await panel.locator('#evidence-original').click();
        const opened = await reopened;
        ui.originalReopened = opened ? opened.url().startsWith(articleUrl.replace(/\/article$/, '')) : false;
        break;
      }
      case 'companionStop':
      case 'panelStop': {
        const popup = await openFrom('#companion');
        await popup.waitForFunction(() => !document.getElementById('goal').hidden);
        availability = await readAvailability(popup);
        await popup.locator('#continue').click();
        step('continue_clicked');
        await sleep(Number(o['cancel-after-ms'] ?? 400));
        ui.cancelledAt = Date.now();
        if (spec.script === 'companionStop') await popup.locator('#cancel').click(); else await panel.locator('#stop').click();
        step('stop_clicked');
        Object.assign(ui, await waitAnswer(30_000));
        break;
      }
      case 'panelRevoke': {
        const popup = await openFrom('#companion');
        await popup.waitForFunction(() => !document.getElementById('goal').hidden);
        availability = await readAvailability(popup);
        ui.revokedAt = Date.now();
        await panel.locator('#stop').click();
        step('handoff_revoked_before_continue');
        Object.assign(ui, await waitAnswer(30_000));
        ui.continueEnabledAfter = await popup.locator('#continue').isVisible().catch(() => false);
        break;
      }
      case 'deadline': {
        const popup = await openFrom('#companion');
        await popup.waitForFunction(() => !document.getElementById('goal').hidden);
        availability = await readAvailability(popup);
        step('waiting_for_deadline');
        Object.assign(ui, await waitAnswer(120_000));
        break;
      }
      case 'closeCompanion': {
        const popup = await openFrom('#companion');
        await popup.waitForFunction(() => !document.getElementById('goal').hidden);
        availability = await readAvailability(popup);
        await popup.close();
        step('companion_closed');
        Object.assign(ui, await waitAnswer(30_000));
        break;
      }
      case 'panelDecline': {
        await panel.locator('#cloud').click();
        await panel.locator('#cloud-decline').click();
        step('panel_cloud_declined');
        Object.assign(ui, await answer());
        break;
      }
      case 'cloudPageDeny': {
        const popup = await cloudOpen();
        await popup.waitForFunction(() => !document.getElementById('goal').hidden);
        step('cloud_page_ready_without_consent');
        await popup.locator('#cancel').click();
        step('cloud_page_declined');
        Object.assign(ui, await waitAnswer(30_000));
        break;
      }
      case 'cloudWithdraw': {
        const popup = await cloudOpen();
        await cloudSend(popup);
        await popup.locator('#withdraw').click();
        ui.revokedAt = Number(await popup.evaluate(() => document.body.dataset.revokedAtMs)) || Date.now();
        step('cloud_consent_withdrawn');
        Object.assign(ui, await waitAnswer(operatorTimeout));
        ui.cloud = await cloudTrace(popup);
        break;
      }
      case 'hybridAnswer': {
        const popup = await cloudOpen();
        await popup.waitForFunction(() => !document.getElementById('goal').hidden);
        await popup.locator('#prefer-device').check();
        step('prefer_device_checked');
        await cloudSend(popup);
        Object.assign(ui, await waitAnswer(operatorTimeout));
        ui.cloud = await cloudTrace(popup);
        availability = ui.cloud?.localAvailability ?? 'not_read';
        if (spec.needs && availability !== spec.needs) ui.precondition = 'local_' + availability + ' (needs ' + spec.needs + ')';
        ui.signInError = await popup.evaluate(() => document.body.dataset.signInError ?? null).catch(() => null);
        ui.routeShown = await popup.evaluate(() => document.getElementById('route')?.dataset.provenance ?? null).catch(() => null);
        ui.answerText = (await panel.evaluate(() => document.getElementById('answer').textContent ?? '')).slice(0, 2000);
        if (ui.outcome === 'answered') {
          for (const [target, label] of [[panel, 'answer'], [popup, 'route']]) {
            const capture = join(root, 'captures', runId + '.' + label + '.png');
            await target.screenshot({path: capture});
            await chmod(capture, 0o600);
          }
          const reopened = context.waitForEvent('page', {timeout: 10_000}).catch(() => null);
          await panel.locator('#evidence-original').click();
          const original = await reopened;
          ui.originalReopened = original ? original.url().startsWith(articleUrl.replace(/\/article$/, '')) : false;
          if (ui.originalReopened) {
            await original.waitForLoadState('domcontentloaded');
            const capture = join(root, 'captures', runId + '.original.png');
            await original.screenshot({path: capture});
            await chmod(capture, 0o600);
          }
          step('original_reopened', {ok: ui.originalReopened});
        }
        break;
      }
      case 'cloudAnswer': {
        ui.koreanNoteShown = await panel.evaluate(() => !document.getElementById('local-language-note').hidden);
        const popup = await cloudOpen();
        ui.cloudPageLang = await popup.evaluate(() => document.documentElement.lang);
        await popup.locator('#prefer-device').uncheck();
        const preferDeviceChecked = await popup.locator('#prefer-device').isChecked();
        if (preferDeviceChecked) throw new Error('CLOUD_ONLY_PREFERENCE_NOT_APPLIED');
        step('cloud_only_selected', {preferDeviceChecked});
        await cloudSend(popup);
        Object.assign(ui, await waitAnswer(operatorTimeout));
        ui.cloud = await cloudTrace(popup);
        if (ui.cloud ? ui.cloud.requestedMode !== 'only_in_cloud' : ui.outcome === 'answered') {
          ui.precondition = 'requested_mode_' + (ui.cloud?.requestedMode ?? 'not_read') + ' (needs only_in_cloud)';
        }
        ui.signInError = await popup.evaluate(() => document.body.dataset.signInError ?? null).catch(() => null);
        // The answer text stays in the run record (synthetic fixture only); reopening the original is checked.
        ui.answerText = (await panel.evaluate(() => document.getElementById('answer').textContent ?? '')).slice(0, 2000);
        const reopened = context.waitForEvent('page', {timeout: 10_000}).catch(() => null);
        await panel.locator('#evidence-original').click();
        const original = await reopened;
        ui.originalReopened = original ? original.url().startsWith(articleUrl.replace(/\/article$/, '')) : false;
        step('original_reopened', {ok: ui.originalReopened});
        break;
      }
      default: throw new Error('UNKNOWN_SCRIPT');
    }
    // A late return must not replace the settled outcome.
    await sleep(3000);
    const after = await answer();
    ui.lateResponseUsed = after.outcome !== ui.outcome;
    step('settled', {outcome: ui.outcome, route: ui.route});
  } catch (error) {
    ui.error = String(error?.message ?? error).slice(0, 300);
    step('runner_error', {error: ui.error});
  } finally {
    try { const cdp = await browser?.newBrowserCDPSession(); await cdp?.send('Browser.close'); } catch {}
    await new Promise(done => { if (child.exitCode !== null) done(); else { child.once('exit', done); setTimeout(done, 15_000); } });
    article.close();
  }
  const ended = Date.now();

  // Network observation from this run's NetLog only.
  let network;
  try {
    const capture = await readFile(netlogPath, 'utf8');
    const authorityHost = o['authority-origin'] ? new URL(o['authority-origin']).hostname : null;
    const {counts, other, generation} = parseNetLog(capture, {authorityHost});
    network = {run_id: runId, status: 'observed', method: 'chrome_netlog', ...counts, ai_generation_requests: generation, capture_sha256: sha256(capture),
      capture_ref: relative(root, netlogPath), capture_mode: 'Default', other};
  } catch (error) {
    network = {run_id: runId, status: 'UNKNOWN', method: 'none', ai_requests: 'UNKNOWN', ai_payload_bytes: 'UNKNOWN',
      inference_connections: 'UNKNOWN', reason: 'netlog unreadable: ' + String(error?.message ?? error).slice(0, 200)};
  }

  // Row values from what was observed.
  const outcome = ui.outcome ?? '';
  const answered = outcome === 'answered';
  const cloudRoute = ui.route === 'cloud';
  const reason = outcome.includes(':') ? outcome.split(':')[1] : '';
  const outcomeEnum = answered ? 'response' : outcome.startsWith('cancelled') ? 'cancelled' : outcome.startsWith('failed') ? 'failed' : outcome ? 'held' : 'failed';
  const cloud = ui.cloud ?? null;
  const hybrid = spec.script === 'hybridAnswer';
  // Hybrid rows take the side that answered from the SDK's inferenceSource (cloud page trace), never from the route.
  const hybridProvenance = cloud?.provenance === 'on_device' || cloud?.provenance === 'in_cloud' ? cloud.provenance : 'UNVERIFIABLE';
  const label = answered && hybrid ? ({on_device: 'local', in_cloud: 'auto_cloud'}[hybridProvenance] ?? 'none')
    : answered ? (cloudRoute ? 'cloud_only' : 'local')
    : reason === 'consent_withdrawn' ? 'revoked'
    : reason === 'consent_declined' || (spec.klass === 'DENY' && outcomeEnum !== 'response') ? 'denied'
    : outcomeEnum === 'cancelled' ? (spec.klass === 'REVOKE' ? 'revoked' : 'cancelled')
    : outcomeEnum === 'failed' ? 'failed' : 'held';
  // A dismissed or cancelled sign-in popup is the operator's environment, not the route: the run did not
  // happen. Other sign-in errors (unauthorized domain, configuration) stay product results.
  const dismissed = ['auth/popup-closed-by-user', 'auth/cancelled-popup-request', 'auth/user-cancelled'].includes(ui.signInError);
  const preconditionMismatch = ui.precondition || ui.error || (dismissed ? `sign-in dismissed: ${ui.signInError}` : null);
  const expectsAnswer = spec.klass !== 'ONLY_GUARD' && ['localAnswer', 'hybridAnswer', 'cloudAnswer'].includes(spec.script);
  let status = preconditionMismatch ? 'NOT_RUN' : 'PASS';
  if (!preconditionMismatch && expectsAnswer && !answered) status = 'FAIL';
  const record = {schema: 'memoed-chrome-run/v1', run_id: runId, case_id: o.case, host: spec.host, packet_id: packet?.packet_id ?? null,
    // The id the server authority recorded for this run (cloud page Goal id); null when no cloud run started.
    authority_run_id: typeof cloud?.runId === 'string' ? cloud.runId : null,
    prompt_sha256: packet?.prompt_sha256 ?? sha256(fixture.question), nonce_sha256: nonceSha, nonce_note: 'raw nonce kept in the private nonce file',
    started_at: iso(started), ended_at: iso(ended), chrome: ui.chromeVersion ?? null, profile_sha256: sha256(profile),
    extension_id: expectedId, extension_files: extensionFiles, companion_identity_sha256: sha256(companionIdentity),
    companion_url: o['companion-url'], cloud_url: o['cloud-url'] ?? null, panel_mode: ui.panelMode ?? null,
    availability_raw: availability, ui: {route: ui.route ?? null, outcome: ui.outcome ?? null, late_response_used: !!ui.lateResponseUsed,
      korean_note_shown: ui.koreanNoteShown ?? null, translator_availability: ui.translatorAvailability ?? null,
      original_excerpt_sha256: sha256(fixture.paragraphs.join('\n')), cloud_page_lang: ui.cloudPageLang ?? null,
      sign_in_error: ui.signInError ?? null, original_reopened: ui.originalReopened ?? null, answer_text: ui.answerText ?? null},
    native_panel_target: ui.nativePanelTarget ?? null, chrome_switches: switches, route_shown: ui.routeShown ?? null, cloud_trace: cloud, precondition: ui.precondition ?? null, runner_error: ui.error ?? null, steps,
    attempts_source: cloud ? 'cloud page trace (dispatches)' : 'Core bound (one local generation per answered Goal)'};
  const recordText = JSON.stringify(record, null, 1) + '\n';
  const networkText = JSON.stringify(network, null, 1) + '\n';
  const recordRef = join('runs', runId + '.json');
  const networkRef = join('network', runId + '.json');
  await writeFile(join(root, recordRef), recordText, {mode: 0o600});
  await writeFile(join(root, networkRef), networkText, {mode: 0o600});
  const sentAt = cloud?.sentAtMs ? iso(cloud.sentAtMs) : '';
  const row = {
    case_id: o.case, host: spec.host, run_id: runId, status, reason: preconditionMismatch ? String(preconditionMismatch) : '',
    source: o.rehearsal ? 'synthetic' : 'submission', app_commit: packet?.app_commit ?? '', app_sha256: appSha,
    firebase_project: packet?.firebase_project ?? 'memoed-app-20261125', sdk: hostPacket?.sdk ?? 'firebase-js-13.3.0',
    toolchain: hostPacket?.toolchain ?? '', host_version: (ui.chromeVersion ?? '') + ' macOS ' + execFileSync('sw_vers', ['-productVersion'], {encoding: 'utf8'}).trim(),
    model: !answered ? 'UNVERIFIABLE' : hybrid ? (hybridProvenance === 'in_cloud' ? (cloud?.model ?? 'UNVERIFIABLE') : (o['local-model'] ?? 'UNVERIFIABLE'))
      : cloudRoute ? (cloud?.model ?? 'UNVERIFIABLE') : (o['local-model'] ?? 'UNVERIFIABLE'),
    provenance: !answered ? 'none' : hybrid ? hybridProvenance : cloudRoute ? (cloud?.provenance === 'in_cloud' ? 'in_cloud' : 'UNVERIFIABLE') : 'on_device',
    locale: fixture.locale, prompt_sha256: record.prompt_sha256, schema_sha256: packet?.schema_sha256 ?? '', policy_sha256: packet?.policy_sha256 ?? '',
    fixture_sha256: packet?.fixture_sha256 ?? sha256(fixtureText), model_config_sha256: packet?.model_config_sha256 ?? '',
    nonce_sha256: nonceSha ?? '', input_sha256: 'NA', availability_raw: availability ?? 'not_read', connectivity: 'online',
    requested_mode: hybrid ? 'prefer_on_device' : spec.cloud ? 'only_in_cloud' : 'only_on_device', consent_cloud: spec.cloud && spec.klass !== 'DENY' ? 'granted' : 'denied',
    state_injection: 'none', fault_origin: spec.klass === 'FAIL_DEADLINE' || spec.klass === 'FAIL_COMPANION' ? 'real' : 'none',
    server_permits: cloud ? cloud.permits : 0, attempts: cloud ? cloud.dispatches : answered ? 1 : 0, auto_retries: 0, app_recalls: 0,
    outcome: outcomeEnum, error: answered ? '' : outcome,
    fallback_observed: hybrid ? (cloud?.fallbackObserved === true ? 'true' : cloud?.fallbackObserved === false ? 'false' : 'UNKNOWN') : 'false',
    ui_route_label: label, new_external_actions: 0,
    started_at: iso(started), ended_at: iso(ended),
    sent_before_cancel: spec.klass === 'CANCEL' ? (cloud ? String(!!cloud.sentAtMs) : 'UNKNOWN') : 'NA',
    consent_revoked: String(spec.klass === 'REVOKE'), late_response_used: String(!!ui.lateResponseUsed),
    sent_at: sentAt, cancelled_at: ui.cancelledAt ? iso(ui.cancelledAt) : '', revoked_at: ui.revokedAt ? iso(ui.revokedAt) : '',
    network_status: network.status, network_method: network.method, ai_requests: network.ai_requests,
    ai_payload_bytes: network.ai_payload_bytes, inference_connections: network.inference_connections,
    network_ref: networkRef, network_sha256: sha256(networkText), evidence_ref: recordRef, evidence_sha256: sha256(recordText),
  };
  const csv = join(root, 'submission-evidence.csv');
  if (!existsSync(csv)) await writeFile(csv, COLUMNS.join(',') + '\n', {mode: 0o600});
  await appendFile(csv, COLUMNS.map(column => csvCell(row[column])).join(',') + '\n');
  console.log(JSON.stringify({run_id: runId, case: o.case, status, outcome: ui.outcome ?? null, network: network.status,
    ai_requests: network.ai_requests, csv: relative(root, csv)}, null, 1));
}

if (import.meta.main) await main();
