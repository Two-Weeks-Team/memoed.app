#!/usr/bin/env node
/** M4-01 lane (d4): start the Gemini Nano download in a real branded Chrome
 * profile on this Mac, and report its state.
 *
 *   node tools/chrome/prepare-nano.mjs check   [--profile DIR]   host, Chrome and profile preconditions
 *   node tools/chrome/prepare-nano.mjs open    [--profile DIR]   open the download page and chrome://on-device-internals
 *
 * The profile defaults to ~/.config/memoed/chrome/evidence-profile, the same
 * persistent branded-Chrome profile tools/chrome/run-cases.mjs uses, so the
 * model is downloaded where the evidence runs look for it. Use --profile to
 * point at another real profile directory.
 *
 * Chrome starts the download only from a page with a user click
 * (LanguageModel.create needs user activation when availability is
 * "downloadable"). This script therefore never clicks: it serves a small
 * page on http://localhost (a secure context) and the person clicks
 * "Start download" there. Chrome is launched as a plain process with no
 * automation or component-update flags; nothing already running is stopped.
 * If the profile is open in another Chrome, the script stops and says so. */
import {execFileSync, spawn} from 'node:child_process';
import {existsSync, readlinkSync, statfsSync} from 'node:fs';
import {createServer} from 'node:http';
import {homedir, totalmem} from 'node:os';
import {resolve} from 'node:path';

const CHROME = process.env.MEMOED_CHROME_BINARY ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const argv = process.argv.slice(2);
const command = argv[0];
const option = name => { const at = argv.indexOf('--' + name); return at >= 0 ? argv[at + 1] : undefined; };
const profile = resolve(option('profile') ?? resolve(homedir(), '.config/memoed/chrome/evidence-profile'));

/** Chrome's own requirements for the on-device model (Prompt API docs): 22 GB free
 * on the profile volume, more than 4 GB VRAM or 16 GB RAM with 4 cores, macOS 13+. */
function preconditions() {
  const fs = statfsSync(existsSync(profile) ? profile : homedir());
  const freeGiB = Number(fs.bavail) * Number(fs.bsize) / 2 ** 30;
  let version = null;
  try { version = execFileSync(CHROME, ['--version'], {encoding: 'utf8', timeout: 10_000}).trim(); } catch {}
  const major = Number(/(\d+)\./.exec(version ?? '')?.[1] ?? 0);
  const macos = execFileSync('sw_vers', ['-productVersion'], {encoding: 'utf8'}).trim();
  const lock = resolve(profile, 'SingletonLock');
  let inUse = null;
  try { inUse = readlinkSync(lock); } catch {}
  const checks = {
    chrome: {version, ok: major >= 138},
    macos: {version: macos, ok: Number(macos.split('.')[0]) >= 13},
    disk: {freeGiB: Math.round(freeGiB * 10) / 10, ok: freeGiB >= 22},
    memory: {totalGiB: Math.round(totalmem() / 2 ** 30), ok: totalmem() >= 16 * 2 ** 30},
    profile: {path: profile, exists: existsSync(profile), inUseBy: inUse, ok: inUse === null},
  };
  return {ok: Object.values(checks).every(check => check.ok), checks};
}

const PAGE = `<!doctype html><meta charset="utf-8"><title>Memoed · Gemini Nano download</title>
<style>body{font:16px system-ui;margin:2rem;max-width:44rem}button{font:inherit;padding:.5rem 1rem}pre{background:#f4f1ea;padding:1rem}</style>
<h1>Gemini Nano for Memoed</h1>
<p>This page asks Chrome for its on-device model. Clicking the button lets Chrome start the download (several GB). Keep this tab open until it reports <b>available</b>. Progress also shows in <code>chrome://on-device-internals</code>.</p>
<p><button id="start">Start download</button> <button id="check">Check again</button></p>
<pre id="log">Checking…</pre>
<script type="module">
const log = document.getElementById('log');
const parts = locale => [{type:'text', languages:[locale]}];
const options = {expectedInputs: parts('en'), expectedOutputs: parts('en')};
async function status() {
  if (!('LanguageModel' in self)) { log.textContent = 'LanguageModel API missing in this Chrome (version or flags).'; return null; }
  const result = {};
  for (const locale of ['en','ko']) {
    try { result[locale] = await LanguageModel.availability({expectedInputs: parts(locale), expectedOutputs: parts(locale)}); }
    catch (error) { result[locale] = 'error: ' + error.name; }
  }
  log.textContent = JSON.stringify({at: new Date().toISOString(), availability: result}, null, 1);
  fetch('/status', {method:'POST', body: JSON.stringify(result)}).catch(() => {});
  return result;
}
document.getElementById('check').onclick = () => status();
document.getElementById('start').onclick = async () => {
  if (!navigator.userActivation.isActive) return;
  try {
    const session = await LanguageModel.create({...options, monitor(m) {
      m.addEventListener('downloadprogress', e => { log.textContent = 'Downloading: ' + Math.round(e.loaded * 100) + '%';
        fetch('/status', {method:'POST', body: JSON.stringify({progress: e.loaded})}).catch(() => {}); });
    }});
    session.destroy();
    await status();
  } catch (error) { log.textContent = 'Chrome did not start the download: ' + error.name + ' ' + error.message; }
};
status();
</script>`;

if (command === 'check') {
  console.log(JSON.stringify(preconditions(), null, 1));
} else if (command === 'open') {
  const state = preconditions();
  console.log(JSON.stringify(state, null, 1));
  if (!state.checks.profile.ok) {
    console.error('The profile is open in another Chrome (' + state.checks.profile.inUseBy + '). Use that window, or close it yourself and run again.');
    process.exit(3);
  }
  if (!state.ok) console.error('Warning: a precondition failed; Chrome may report "unavailable".');
  const server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/status') {
      let body = '';
      req.on('data', chunk => { body += chunk; if (body.length > 4096) req.destroy(); });
      req.on('end', () => { console.log(new Date().toISOString(), 'page reports', body); res.end(); });
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'");
    res.end(PAGE);
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const url = 'http://localhost:' + server.address().port + '/';
  const chrome = spawn(CHROME, ['--user-data-dir=' + profile, '--no-first-run', '--new-window', url, 'chrome://on-device-internals'],
    {stdio: 'ignore', detached: true});
  chrome.unref();
  console.log('\nOpened ' + url + ' in branded Chrome with profile ' + profile + '.');
  console.log('Next (person): click "Start download" in that tab, keep it open, and watch chrome://on-device-internals.');
  console.log('This script keeps serving the page and logs what it reports. Press Ctrl-C when availability is "available".');
} else {
  console.error('usage: prepare-nano.mjs check|open [--profile DIR]');
  process.exit(2);
}
