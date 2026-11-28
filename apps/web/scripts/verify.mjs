// In-scope regression verification suite for Memoed Web (apps/web).
// Uses Node built-ins + native CDP WebSocket against headless Chrome/Chromium when available.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildWeb, validateDist } from './build.mjs';
import { DEPLOY_MANIFEST, DIST_DIR } from './manifest.mjs';
import { createStaticServer } from './serve.mjs';
import {
  buildPreparationPlan,
  createInitialState,
  getVisitInfo,
  searchSources,
} from '../src/workspace/data.js';
import {
  STORAGE_KEY,
  applyWorkspaceSnapshot,
  createWorkspaceStorage,
  mergeWorkspaceSnapshots,
  serializeWorkspaceState,
} from '../src/workspace/storage.js';

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

function findChromeBinary() {
  for (const bin of CHROME_CANDIDATES) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Stage 1: Deterministic Build, Structural Audio/Cue Check & Explicit Dist Gate
// ---------------------------------------------------------------------------
async function runBuildChecks() {
  const first = await buildWeb({ quiet: true });
  const second = await buildWeb({ quiet: true });
  assert.equal(first.combinedHash, second.combinedHash, 'Build output must be deterministic across repeated runs');
  assert.equal(first.files.length, DEPLOY_MANIFEST.length, 'Built file count must match explicit manifest');
  const validated = validateDist(DIST_DIR);
  assert.equal(validated.length, DEPLOY_MANIFEST.length);

  // Build output must never include test files, Wrangler config, package metadata, or build scripts
  for (const excluded of ['tests/browser.mjs', 'wrangler.jsonc', 'package.json', 'package-lock.json', 'scripts/build.mjs']) {
    assert.equal(fs.existsSync(path.join(DIST_DIR, excluded)), false, `Excluded file leaked into dist: ${excluded}`);
  }

  console.log(`PASS [1/4] Deterministic build & structural asset gate (${first.files.length} files, sha256:${first.combinedHash.slice(0, 12)})`);
  return first;
}

// ---------------------------------------------------------------------------
// Stage 2: Pure Domain, Multi-Tab Merge & Write-Failure Unit Checks
// ---------------------------------------------------------------------------
async function runUnitChecks() {
  // Conservative VisitPolicy & Preparation consequences
  const st = createInitialState();
  const byId = (id) => st.sources.find((s) => s.id === id);

  assert.equal(getVisitInfo(byId('src-w-sunrise'), st).code, 'readInfo');
  assert.equal(getVisitInfo(byId('src-w-sunrise'), st).canConfirm, false);
  assert.equal(getVisitInfo(byId('src-sc-photo'), st).code, 'othersMaterial');
  assert.equal(getVisitInfo(byId('src-hj-photo'), st).code, 'mention');
  assert.equal(getVisitInfo(byId('src-gm-photo'), st).code, 'confirmedByMe');
  assert.equal(getVisitInfo(byId('src-gp-photo'), st).code, 'photoOrVoice');
  assert.equal(getVisitInfo(byId('src-gp-photo'), st).canConfirm, true);

  const defaultPlan = buildPreparationPlan(st);
  assert.equal(defaultPlan.decisions[0].isConflict, true);

  st.sunriseChoice = 'read';
  assert.match(buildPreparationPlan(st).decisions[0].title, /North Breakwater/i);

  // Reassigning Oct 25 dawn note to Gangmun clears Gyeongpo conflict without altering unrelated later plans
  st.corrections['src-gp-voice2'] = { placeId: 'gangmun', updatedAt: 'Nov 24, 2026' };
  const correctedPlan = buildPreparationPlan(st);
  assert.equal(correctedPlan.decisions[0].isConflict, false);
  assert.match(correctedPlan.decisions[1].title, /reassigned dawn note/i);
  assert.equal(correctedPlan.later[0].place, 'Hyeopjae Beach · Jeju');

  // Search respects scope
  st.searchQuery = 'sunrise';
  st.searchScope = 'reading';
  const readingMatches = searchSources(st);
  assert.ok(readingMatches.length > 0 && readingMatches.every((s) => s.origin === 'savedWeb'));

  // Search respects blank/sample-hidden mode: hides sample records while finding personal records
  const blankState = createInitialState();
  blankState.emptyWorkspace = true;
  blankState.sources.unshift({
    id: 'src-user-note-blank-1',
    isUserCapture: true,
    kind: 'note',
    origin: 'ownCapture',
    title: 'Personal sunrise checklist',
    excerpt: 'Bring spare gloves for dawn walk.',
    searchTerms: 'personal sunrise checklist gloves dawn',
  });
  blankState.searchQuery = 'sunrise';
  const blankMatches = searchSources(blankState);
  assert.equal(blankMatches.length, 1, 'Search in blank mode must return only matching personal records');
  assert.equal(blankMatches[0].id, 'src-user-note-blank-1');

  // Storage serialization strips ephemeral blob: URLs and preserves durable blobId
  const userState = createInitialState();
  userState.sources.unshift({
    id: 'src-user-photo-1',
    isUserCapture: true,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    blobId: 'blob-photo-1',
    kind: 'photo',
    origin: 'ownCapture',
    title: 'Morning swell',
    media: 'blob:http://127.0.0.1/ephemeral-photo',
    excerpt: 'Calm morning tide.',
    dayKey: '2026-11-24',
    dayLabel: 'November 24, 2026',
    timeLabel: '9:00 AM',
    occurredIso: '2026-11-24T09:00',
  });
  userState.sunriseChoice = 'recheck';
  userState._meta.sunriseChoiceAtMs = 1100;
  userState.extraPlanIds = ['src-user-photo-1'];
  userState._meta.extraPlanMeta['src-user-photo-1'] = { included: true, updatedAtMs: 1100 };
  userState.removedSourceIds = ['src-uc-photo'];
  userState._meta.removedMeta['src-uc-photo'] = { removed: true, updatedAtMs: 1100 };

  const serialized = serializeWorkspaceState(userState, () => '2026-11-24T00:00:00.000Z');
  assert.equal(serialized.userSources.length, 1);
  assert.equal(serialized.userSources[0].media, null, 'Transient blob: URL must be stripped before localStorage write');
  assert.equal(serialized.userSources[0].blobId, 'blob-photo-1');

  const rehydrated = applyWorkspaceSnapshot(
    createInitialState(),
    serialized,
    new Map([['blob-photo-1', 'blob:http://127.0.0.1/rehydrated-photo']])
  );
  assert.equal(rehydrated.sources[0].id, 'src-user-photo-1');
  assert.equal(rehydrated.sources[0].media, 'blob:http://127.0.0.1/rehydrated-photo');
  assert.equal(rehydrated.sunriseChoice, 'recheck');
  assert.deepEqual(rehydrated.removedSourceIds, ['src-uc-photo']);

  // Missing blob degrades cleanly without stale blob: URL
  const missingBlobState = applyWorkspaceSnapshot(createInitialState(), serialized, new Map());
  assert.equal(missingBlobState.sources[0].media, null);
  assert.equal(missingBlobState.sources[0].mediaUnavailable, true);

  // Simultaneous / stale-tab merge: Tab A saves Note A + picks sunrise='read';
  // stale Tab B (which never saw Tab A's save and never touched sunriseChoice) saves Note B + confirms Gyeongpo!
  const sharedStorageMap = new Map();
  const sharedLocalStorage = {
    getItem: (k) => (sharedStorageMap.has(k) ? sharedStorageMap.get(k) : null),
    setItem: (k, v) => sharedStorageMap.set(k, String(v)),
    removeItem: (k) => sharedStorageMap.delete(k),
  };

  let clockMs = 1_764_000_000_000;
  const tickNow = () => {
    clockMs += 1000;
    return new Date(clockMs).toISOString();
  };

  const tabAStorage = createWorkspaceStorage({ localStorage: sharedLocalStorage, indexedDB: null, now: tickNow });
  const tabBStorage = createWorkspaceStorage({ localStorage: sharedLocalStorage, indexedDB: null, now: tickNow });

  const tabAState = tabAStorage.loadSync(createInitialState()).state;
  const tabBState = tabBStorage.loadSync(createInitialState()).state;

  // Tab A saves Note A and sets manual sunrise choice to 'read'
  tabAState.sources.unshift({
    id: 'src-user-note-a',
    isUserCapture: true,
    createdAtMs: clockMs + 50,
    updatedAtMs: clockMs + 50,
    kind: 'note',
    origin: 'ownCapture',
    title: 'Tab A record',
    excerpt: 'Saved in tab A.',
    dayKey: '2026-11-24',
    dayLabel: 'November 24, 2026',
    timeLabel: '9:01 AM',
    occurredIso: '2026-11-24T09:01',
  });
  tabAState.sunriseChoice = 'read';
  tabAState._meta.sunriseChoiceAtMs = clockMs + 60;
  const resA = await tabAStorage.save(tabAState, createInitialState);
  assert.equal(resA.ok, true);

  // Stale Tab B saves Note B and confirms Gyeongpo visit without touching sunriseChoice
  tabBState.sources.unshift({
    id: 'src-user-note-b',
    isUserCapture: true,
    createdAtMs: clockMs + 500,
    updatedAtMs: clockMs + 500,
    kind: 'note',
    origin: 'ownCapture',
    title: 'Tab B record',
    excerpt: 'Saved in stale tab B.',
    dayKey: '2026-11-24',
    dayLabel: 'November 24, 2026',
    timeLabel: '9:02 AM',
    occurredIso: '2026-11-24T09:02',
  });
  tabBState.confirmedPlaces.gyeongpo = { dayKey: '2025-08-16', dateLabel: 'Aug 16, 2025', note: 'Confirmed in tab B.' };
  tabBState._meta.confirmedPlacesMeta.gyeongpo = { updatedAtMs: clockMs + 510 };
  const resB = await tabBStorage.save(tabBState, createInitialState);
  assert.equal(resB.ok, true);
  assert.equal(resB.mergedFromRemote, true, 'Stale tab B save must detect and merge remote revision');

  const mergedLoaded = tabAStorage.loadSync(createInitialState()).state;
  const userIds = mergedLoaded.sources.filter((s) => s.isUserCapture).map((s) => s.id);
  assert.ok(userIds.includes('src-user-note-a'), 'Tab A personal record must survive stale Tab B save');
  assert.ok(userIds.includes('src-user-note-b'), 'Tab B personal record must be saved');
  assert.equal(mergedLoaded.sunriseChoice, 'read', 'Tab A manual sunrise choice must survive stale Tab B save');
  assert.ok(mergedLoaded.confirmedPlaces.gyeongpo, 'Tab B confirmed visit must survive merge');

  // Reset Gangneung sample restores sample state (sunriseChoice, sample confirmations, sample removals)
  // while preserving the user's own personal records!
  const resetRes = await tabAStorage.resetSample(tabAState, createInitialState);
  assert.equal(resetRes.ok, true);
  const preResetSnap = serializeWorkspaceState(tabBState, tickNow);
  const postResetSnap = JSON.parse(sharedStorageMap.get(STORAGE_KEY));
  const mergedAfterReset = mergeWorkspaceSnapshots(postResetSnap, preResetSnap, tickNow);
  assert.equal(mergedAfterReset.sunriseChoice, 'mine', 'Sample sunriseChoice must reset to default and not resurrect from stale tab');
  assert.equal(Boolean(mergedAfterReset.confirmedPlaces.gyeongpo), false, 'Sample visit confirmation must reset');
  assert.equal(mergedAfterReset.userSources.length, 2, 'Reset Gangneung sample must preserve user-captured personal records');

  // Failed localStorage write is reported gracefully without throwing
  let failWrites = false;
  const flakyStorage = {
    getItem: () => null,
    setItem: (k) => {
      if (failWrites && k === STORAGE_KEY) {
        const err = new Error('Quota exceeded');
        err.name = 'QuotaExceededError';
        throw err;
      }
    },
    removeItem: () => {},
  };
  const flakyStore = createWorkspaceStorage({ localStorage: flakyStorage, indexedDB: null });
  failWrites = true;
  const failedSave = await flakyStore.save(createInitialState(), createInitialState);
  assert.equal(failedSave.ok, false);
  assert.match(failedSave.error || '', /quota/i);

  console.log('PASS [2/4] Domain VisitPolicy, multi-tab merge, reset tombstone, and write-failure unit checks');
}

// ---------------------------------------------------------------------------
// Stage 3: Live Static HTTP Route, Range, and Missing-Media Gate
// ---------------------------------------------------------------------------
async function runHttpChecks(baseUrl) {
  for (const item of DEPLOY_MANIFEST) {
    const res = await fetch(`${baseUrl}/${item.out}`);
    assert.equal(res.status, 200, `Expected 200 for /${item.out}, got ${res.status}`);
    const body = Buffer.from(await res.arrayBuffer());
    const expectedSize = fs.statSync(path.join(DIST_DIR, item.out)).size;
    assert.equal(body.byteLength, expectedSize, `Byte length mismatch for /${item.out}`);
  }

  const rootRes = await fetch(`${baseUrl}/`);
  assert.equal(rootRes.status, 200);
  const rootHtml = await rootRes.text();
  assert.match(rootHtml, /id="vm-audio"/);
  assert.match(rootHtml, /\/assets\/audio\/gangmun-voice\.wav/);
  assert.match(rootHtml, /\/assets\/audio\/gangmun-cues\.json/);

  const wsRes = await fetch(`${baseUrl}/workspace/`);
  assert.equal(wsRes.status, 200);
  assert.match(await wsRes.text(), /\/workspace\/workspace\.js/);

  // Canonical trailing slash redirect for /workspace
  const noSlash = await fetch(`${baseUrl}/workspace?view=memories`, { redirect: 'manual' });
  assert.equal(noSlash.status, 308);
  assert.equal(noSlash.headers.get('location'), '/workspace/?view=memories');

  // Compatibility redirect at /workspace.html
  const compat = await fetch(`${baseUrl}/workspace.html?view=preparation&open=src-gp-voice2`);
  assert.equal(compat.status, 200);
  assert.match(await compat.text(), /\/workspace\//);

  // HTTP Range check for WAV audio
  const rangeRes = await fetch(`${baseUrl}/assets/audio/gangmun-voice.wav`, {
    headers: { Range: 'bytes=0-1023' },
  });
  assert.equal(rangeRes.status, 206);
  const chunk = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(chunk.byteLength, 1024);
  assert.equal(chunk.subarray(0, 4).toString('ascii'), 'RIFF');

  // Non-public / non-existent files must 404 (with branded 404 page)
  for (const missingPath of ['/nonexistent-page', '/wrangler.jsonc', '/tests/browser.mjs', '/package.json', '/package-lock.json']) {
    const r = await fetch(`${baseUrl}${missingPath}`);
    assert.equal(r.status, 404, `Expected 404 for ${missingPath}, got ${r.status}`);
  }

  console.log(`PASS [3/4] Static HTTP route, Range 206, compatibility redirect, and 404 isolation checks (${DEPLOY_MANIFEST.length} assets)`);
}

// ---------------------------------------------------------------------------
// Minimal Native CDP Client (Node built-in WebSocket + fetch)
// ---------------------------------------------------------------------------
async function launchChrome(chromeBin) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memoed-web-verify-'));
  const proc = spawn(
    chromeBin,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--autoplay-policy=no-user-gesture-required',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let stderrBuf = '';
  const wsUrl = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Chrome startup timed out. stderr:\n${stderrBuf}`)), 15000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(m[1]);
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Chrome exited early (${code}). stderr:\n${stderrBuf}`));
    });
  });

  const debugOrigin = wsUrl.replace(/^ws:\/\//, 'http://').split('/devtools/')[0];

  async function close() {
    if (!proc.killed) {
      proc.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch {}
          resolve();
        }, 3000);
        proc.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }

  async function openPage() {
    const targetRes = await fetch(`${debugOrigin}/json/new?about:blank`, { method: 'PUT' });
    const target = await targetRes.json();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id) {
        const slot = pending.get(msg.id);
        if (slot) {
          pending.delete(msg.id);
          if (msg.error) slot.reject(new Error(`CDP ${slot.method}: ${msg.error.message}`));
          else slot.resolve(msg.result);
        }
      } else if (msg.method) {
        const set = listeners.get(msg.method);
        if (set) {
          for (const fn of set) fn(msg.params);
        }
      }
    });

    function send(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    function on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, new Set());
      listeners.get(method).add(fn);
      return () => listeners.get(method)?.delete(fn);
    }

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Network.enable');

    const diagnostics = {
      consoleErrors: [],
      pageErrors: [],
      badResponses: [],
      externalRequests: [],
    };

    on('Runtime.consoleAPICalled', (p) => {
      if (p.type === 'error') {
        diagnostics.consoleErrors.push(p.args.map((a) => a.value ?? a.description ?? '').join(' '));
      }
    });
    on('Runtime.exceptionThrown', (p) => {
      diagnostics.pageErrors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'Exception');
    });
    on('Network.responseReceived', (p) => {
      const url = p.response?.url || '';
      if (p.response?.status >= 400) {
        diagnostics.badResponses.push(`${p.response.status} ${url}`);
      }
    });
    on('Network.requestWillBeSent', (p) => {
      const url = p.request?.url || '';
      if (/^https?:\/\//i.test(url) && !url.startsWith('http://127.0.0.1:')) {
        diagnostics.externalRequests.push(url);
      }
    });

    async function setViewport(width, height, mobile = false) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: mobile ? 2 : 1,
        mobile,
      });
    }

    async function evalJs(expression) {
      const res = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw new Error(`Page eval failed: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
      }
      return res.result?.value;
    }

    async function goto(url) {
      const loaded = new Promise((resolve) => {
        const off = on('Page.loadEventFired', () => {
          off();
          resolve();
        });
      });
      await send('Page.navigate', { url });
      await loaded;
      await sleep(180);
    }

    async function waitFor(predicateJs, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await evalJs(predicateJs)) return;
        await sleep(60);
      }
      throw new Error(`Timed out waiting for: ${predicateJs}`);
    }

    async function closePage() {
      try { ws.close(); } catch {}
      try { await fetch(`${debugOrigin}/json/close/${target.id}`); } catch {}
    }

    return { send, on, diagnostics, setViewport, evalJs, goto, waitFor, closePage };
  }

  return { openPage, close };
}

// ---------------------------------------------------------------------------
// Stage 4: Headless Chromium E2E Regression Suite
// ---------------------------------------------------------------------------
async function runBrowserChecks(baseUrl) {
  const chromeBin = findChromeBinary();
  if (!chromeBin) {
    if (process.env.REQUIRE_BROWSER === '1') {
      throw new Error('No Chrome/Chromium binary found and REQUIRE_BROWSER=1.');
    }
    console.log('SKIP [4/4] Headless browser binary not found (set CHROME_BIN to run local E2E)');
    return;
  }

  const browser = await launchChrome(chromeBin);
  try {
    // --- 4A: Landing (/) viewports, audio seek, Chrome exact drag, Memory, Prep ---
    const landing = await browser.openPage();
    try {
      await landing.setViewport(1440, 900, false);
      await landing.goto(`${baseUrl}/`);
      await landing.waitFor(`document.querySelectorAll('#vm-transcript .vm-w').length > 0`);

      for (const [w, h, mob] of [
        [1440, 900, false],
        [390, 844, true],
        [320, 568, true],
      ]) {
        await landing.setViewport(w, h, mob);
        await sleep(100);
        const layout = await landing.evalJs(`(() => {
          const imgs = [...document.querySelectorAll('img')].filter(img => {
            const r = img.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          });
          const broken = imgs.filter(img => !img.complete || img.naturalWidth === 0).map(i => i.src);
          return {
            overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            imgCount: imgs.length,
            broken,
          };
        })()`);
        assert.equal(layout.overflowX, 0, `Landing horizontal overflow at ${w}px: ${layout.overflowX}`);
        assert.ok(layout.imgCount >= 4, `Expected >=4 visible images on landing at ${w}px`);
        assert.deepEqual(layout.broken, [], `Broken landing images at ${w}px: ${layout.broken.join(', ')}`);
      }

      await landing.setViewport(1440, 900, false);

      // Blob-backed seekable audio check
      await landing.evalJs(`document.getElementById('vm-play-btn').click()`);
      await landing.waitFor(`(() => {
        const a = document.getElementById('vm-audio');
        return a && a.seekable.length > 0 && a.seekable.end(0) > 1.0;
      })()`, 8000);
      await landing.evalJs(`document.getElementById('vm-play-btn').click()`);
      const seekCheck = await landing.evalJs(`(async () => {
        const track = document.getElementById('vm-wave-track');
        const audio = document.getElementById('vm-audio');
        const before = audio.currentTime;
        track.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        track.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        await new Promise(r => setTimeout(r, 80));
        return {
          duration: audio.duration,
          seekableEnd: audio.seekable.end(0),
          before,
          after: audio.currentTime,
        };
      })()`);
      assert.ok(seekCheck.duration > 1 && Math.abs(seekCheck.seekableEnd - seekCheck.duration) < 0.1);
      assert.ok(seekCheck.after > seekCheck.before + 0.3, `Expected seek to advance currentTime (${seekCheck.before} -> ${seekCheck.after})`);

      // Chrome highlighter: starts 0 saved -> exact dragged substring saved -> removed
      const clipRes = await landing.evalJs(`(() => {
        const initialCount = document.getElementById('clip-count').textContent.trim();
        const span = document.querySelector('[data-sentence="s1"]');
        const textNode = span.firstChild;
        const phrase = 'north end stays quieter';
        const idx = textNode.nodeValue.indexOf(phrase);
        const range = document.createRange();
        range.setStart(textNode, idx);
        range.setEnd(textNode, idx + phrase.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        document.getElementById('clip-save-btn').click();
        const savedCount = document.getElementById('clip-count').textContent.trim();
        const savedQuote = document.querySelector('[data-testid="saved-clip-item"] blockquote')?.textContent.trim();
        document.querySelector('.clip-remove-btn')?.click();
        const afterRemove = document.getElementById('clip-count').textContent.trim();
        return { initialCount, savedCount, savedQuote, afterRemove };
      })()`);
      assert.equal(clipRes.initialCount, '0 saved');
      assert.equal(clipRes.savedCount, '1 saved');
      assert.equal(clipRes.savedQuote, '“north end stays quieter”');
      assert.equal(clipRes.afterRemove, '0 saved');

      // Memory & Ask + Evidence drawer + Preparation theme switch
      const interactRes = await landing.evalJs(`(() => {
        const cards = [...document.querySelectorAll('#mem-answer-grid .ans-place')].map(e => e.textContent.trim());
        document.querySelector('[data-testid="evidence-open-gangmun"]').click();
        const drawerVisible = !document.getElementById('mem-evidence-drawer').hidden;
        document.querySelector('[data-testid="prep-choice-read"]').click();
        return {
          cards,
          drawerVisible,
          tone: document.getElementById('prep-decision-stage').dataset.choiceTone,
        };
      })()`);
      assert.deepEqual(interactRes.cards, ['Gangmun Beach', 'Sokcho Beach']);
      assert.equal(interactRes.drawerVisible, true);
      assert.equal(interactRes.tone, 'read');

      assert.deepEqual(landing.diagnostics.badResponses, []);
      assert.deepEqual(landing.diagnostics.consoleErrors, []);
      assert.deepEqual(landing.diagnostics.pageErrors, []);
      assert.deepEqual(landing.diagnostics.externalRequests, []);
    } finally {
      await landing.closePage();
    }

    // --- 4B: Reduced-Motion 320x568 First-Fold + Play Demo Sync ---
    const reduced = await browser.openPage();
    try {
      await reduced.setViewport(320, 568, true);
      await reduced.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      await reduced.goto(`${baseUrl}/`);
      await reduced.waitFor(`document.getElementById('vm-stage')?.dataset.state === 'reduced-step'`);
      const foldCheck = await reduced.evalJs(`({
        scrollWidth: document.documentElement.scrollWidth,
        prepBottom: document.getElementById('vm-prep-dock').getBoundingClientRect().bottom,
        innerHeight: window.innerHeight,
      })`);
      assert.equal(foldCheck.scrollWidth, 320);
      assert.ok(foldCheck.prepBottom <= foldCheck.innerHeight);
      await reduced.evalJs(`document.getElementById('vm-play-btn').click()`);
      await reduced.waitFor(`document.getElementById('vm-stage')?.dataset.state === 'playing-audio'`, 8000);
      assert.equal(await reduced.evalJs(`document.getElementById('vm-fly-word').dataset.flying`), 'false');
      assert.deepEqual(reduced.diagnostics.pageErrors, []);
    } finally {
      await reduced.closePage();
    }

    // --- 4C: Workspace Compat Redirect, Durable Photo & Recorded Voice Reload Playback, Multi-Tab Merge, Write Failure ---
    const ws = await browser.openPage();
    try {
      await ws.setViewport(1440, 900, false);
      await ws.goto(`${baseUrl}/workspace.html?view=preparation&open=src-gp-voice2`);
      await ws.waitFor(`window.location.pathname === '/workspace/' && document.documentElement.dataset.workspaceReady === 'true'`);

      for (const [w, h, mob] of [
        [1440, 900, false],
        [390, 844, true],
        [320, 568, true],
      ]) {
        await ws.setViewport(w, h, mob);
        await sleep(80);
        assert.equal(await ws.evalJs(`Math.max(0, document.documentElement.scrollWidth - window.innerWidth)`), 0);
      }
      await ws.setViewport(1440, 900, false);

      // Record a REAL MediaRecorder voice clip (using Chrome's fake audio stream), save it, and save a real PNG photo
      await ws.evalJs(`document.querySelector('[data-testid="nav-capture"]').click()`);
      await ws.evalJs(`(async () => {
        document.getElementById('open-voice-capture').click();
        document.getElementById('start-mic-btn').click();
      })()`);
      await ws.waitFor(`Boolean(document.querySelector('[data-testid="recording-active"]'))`, 6000);
      await sleep(750);
      await ws.evalJs(`document.getElementById('stop-mic-btn').click()`);
      await ws.waitFor(`Boolean(document.getElementById('save-recorded-voice-btn'))`, 6000);
      await ws.evalJs(`(() => {
        const cap = document.getElementById('voice-caption-input');
        cap.value = 'Recorded boardwalk check';
        cap.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('save-recorded-voice-btn').click();
      })()`);
      await ws.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.includes('My voice memo')`);

      // Upload a real PNG photo persisted in IndexedDB
      await ws.evalJs(`(async () => {
        document.getElementById('open-photo-capture').click();
        const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const bin = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
        const file = new File([bin], 'anmok-pier.png', { type: 'image/png' });
        const input = document.getElementById('photo-file-input');
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 120));
        const cap = document.getElementById('photo-caption-input');
        cap.value = 'Anmok dawn photo';
        cap.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('save-photo-btn').click();
      })()`);
      await ws.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim() === 'Anmok dawn photo'`);

      // Reload /workspace/?view=memories and verify BOTH recorded voice audio AND uploaded photo rehydrate & play/render!
      await ws.goto(`${baseUrl}/workspace/?view=memories`);
      await ws.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);

      const durableMediaCheck = await ws.evalJs(`(async () => {
        const rows = [...document.querySelectorAll('.feed-row')];
        const photoRow = rows.find(r => r.textContent.includes('Anmok dawn photo'));
        const voiceRow = rows.find(r => r.textContent.includes('Recorded boardwalk check'));
        if (!photoRow || !voiceRow) return { photoFound: Boolean(photoRow), voiceFound: Boolean(voiceRow) };

        // Check photo renders in rail when reopened
        photoRow.click();
        const railImg = document.querySelector('#rail-content img');
        if (railImg && !railImg.complete) {
          await new Promise(r => { railImg.onload = r; railImg.onerror = r; setTimeout(r, 2000); });
        }
        const photoReopenedOk = Boolean(railImg && railImg.src.startsWith('blob:') && railImg.complete && railImg.naturalWidth === 1);

        // Re-query after renderAll() replaced canvas rows, then reopen recorded voice and verify playback
        const freshVoiceRow = [...document.querySelectorAll('.feed-row')].find(r => r.textContent.includes('Recorded boardwalk check'));
        freshVoiceRow?.click();
        const audio = document.querySelector('#rail-content audio');
        let voicePlayable = false;
        let voiceSrc = audio?.getAttribute('src') || '';
        if (audio) {
          if (audio.readyState < 1) {
            await new Promise(r => { audio.onloadedmetadata = r; audio.onerror = r; setTimeout(r, 2500); });
          }
          try {
            await audio.play();
            voicePlayable = !audio.paused && !audio.error;
            audio.pause();
          } catch {
            voicePlayable = audio.readyState >= 1 && !audio.error;
          }
        }
        return { photoFound: true, voiceFound: true, photoReopenedOk, voiceSrc, voicePlayable };
      })()`);
      assert.equal(durableMediaCheck.photoFound, true, 'Saved photo must survive reload');
      assert.equal(durableMediaCheck.voiceFound, true, 'Saved voice recording must survive reload');
      assert.equal(durableMediaCheck.photoReopenedOk, true, 'Reopened photo must load from IndexedDB blob');
      assert.ok(durableMediaCheck.voiceSrc.startsWith('blob:'), 'Reopened voice recording must rehydrate blob URL from IndexedDB');
      assert.equal(durableMediaCheck.voicePlayable, true, 'Reopened recorded voice audio must be playable after reload');

      // Real TWO-TAB simultaneous Save race test (Blue + Green fired concurrently across two open tabs!)
      const wsTab2 = await browser.openPage();
      try {
        await wsTab2.setViewport(1440, 900, false);
        await ws.goto(`${baseUrl}/workspace/?view=capture`);
        await wsTab2.goto(`${baseUrl}/workspace/?view=capture`);
        await Promise.all([
          ws.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`),
          wsTab2.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`),
        ]);

        // Run 3 simultaneous Blue + Green save bursts across two open tabs with ZERO artificial delay
        for (const round of [1, 2, 3]) {
          await Promise.all([
            ws.evalJs(`(() => {
              document.getElementById('open-note-capture').click();
              const t = document.getElementById('note-title-input');
              const b = document.getElementById('note-body-input');
              t.value = 'Blue ${round}';
              t.dispatchEvent(new Event('input', { bubbles: true }));
              b.value = 'Blue note round ${round}.';
              b.dispatchEvent(new Event('input', { bubbles: true }));
            })()`),
            wsTab2.evalJs(`(() => {
              document.getElementById('open-note-capture').click();
              const t = document.getElementById('note-title-input');
              const b = document.getElementById('note-body-input');
              t.value = 'Green ${round}';
              t.dispatchEvent(new Event('input', { bubbles: true }));
              b.value = 'Green note round ${round}.';
              b.dispatchEvent(new Event('input', { bubbles: true }));
            })()`),
          ]);

          // Click Save in BOTH tabs at the exact same instant
          await Promise.all([
            ws.evalJs(`document.getElementById('save-note-btn').click()`),
            wsTab2.evalJs(`document.getElementById('save-note-btn').click()`),
          ]);

          await Promise.all([
            ws.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim() === 'Blue ${round}'`),
            wsTab2.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim() === 'Green ${round}'`),
          ]);
        }

        // Also verify stale-tab save preserves Tab 1 manual sunriseChoice ('read')
        await wsTab2.evalJs(`window.addEventListener('storage', (e) => e.stopImmediatePropagation(), true);`);
        await ws.evalJs(`(() => {
          document.querySelector('[data-testid="nav-preparation"]').click();
          document.querySelector('[data-testid="choice-read"]').click();
        })()`);
        await ws.waitFor(`document.querySelector('[data-testid="prep-sunrise-title"]')?.textContent.includes('North Breakwater')`);

        await wsTab2.evalJs(`(() => {
          document.getElementById('open-note-capture').click();
          const t = document.getElementById('note-title-input');
          const b = document.getElementById('note-body-input');
          t.value = 'Green Stale Choice Test';
          t.dispatchEvent(new Event('input', { bubbles: true }));
          b.value = 'Saved from stale tab without overwriting sunrise choice.';
          b.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('save-note-btn').click();
        })()`);
        await wsTab2.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim() === 'Green Stale Choice Test'`);

        // Reload and verify ALL Blue 1..3, Green 1..3, Green Stale Choice Test, AND manual sunriseChoice survived!
        await wsTab2.goto(`${baseUrl}/workspace/?view=memories`);
        await wsTab2.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);
        const twoTabResult = await wsTab2.evalJs(`(() => {
          const text = document.getElementById('ws-canvas').textContent;
          const expected = ['Blue 1', 'Green 1', 'Blue 2', 'Green 2', 'Blue 3', 'Green 3', 'Green Stale Choice Test'];
          const missing = expected.filter(label => !text.includes(label));
          document.querySelector('[data-testid="nav-preparation"]').click();
          const sunriseTitle = document.querySelector('[data-testid="prep-sunrise-title"]')?.textContent.trim();
          return { missing, sunriseTitle };
        })()`);
        assert.deepEqual(twoTabResult.missing, [], `Simultaneous two-tab saves lost records: ${twoTabResult.missing.join(', ')}`);
        assert.match(twoTabResult.sunriseTitle || '', /North Breakwater/i, 'Manual sunriseChoice must survive stale tab save');

        // Graceful failed write reporting when localStorage.setItem throws QuotaExceededError
        await wsTab2.evalJs(`(() => {
          window.__origSetItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function () {
            const err = new Error('Simulated quota limit');
            err.name = 'QuotaExceededError';
            throw err;
          };
          document.querySelector('[data-testid="nav-capture"]').click();
          document.getElementById('open-note-capture').click();
          const b = document.getElementById('note-body-input');
          b.value = 'Note during full storage';
          b.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('save-note-btn').click();
        })()`);
        await wsTab2.waitFor(`Boolean(document.querySelector('[data-testid="storage-error-banner"]'))`, 6000);
        const failedWriteBanner = await wsTab2.evalJs(`(() => {
          const txt = document.querySelector('[data-testid="storage-error-banner"]')?.textContent.trim() || '';
          if (window.__origSetItem) { Storage.prototype.setItem = window.__origSetItem; delete window.__origSetItem; }
          return txt;
        })()`);
        assert.match(failedWriteBanner, /could not save|quota/i, 'Failed storage write must surface a visible warning banner');
      } finally {
        await wsTab2.closePage();
      }

      // Reset Gangneung sample restores sample sunrise choice & sample items while preserving user's own captures & media!
      await ws.evalJs(`(() => {
        document.getElementById('desktop-options-menu').setAttribute('open', '');
        document.getElementById('reset-sample-btn').click();
      })()`);
      await ws.waitFor(`document.getElementById('toast-text')?.textContent.includes('reset')`, 6000);
      await ws.goto(`${baseUrl}/workspace/?view=memories`);
      await ws.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);
      const afterReset = await ws.evalJs(`(async () => {
        const text = document.getElementById('ws-canvas').textContent;
        const userRecordsPreserved =
          text.includes('Blue 1') && text.includes('Green 1') && text.includes('Anmok dawn photo');
        const photoRow = [...document.querySelectorAll('.feed-row')].find(r => r.textContent.includes('Anmok dawn photo'));
        photoRow?.click();
        const railImg = document.querySelector('#rail-content img');
        if (railImg && !railImg.complete) {
          await new Promise(r => { railImg.onload = r; railImg.onerror = r; setTimeout(r, 2000); });
        }
        const photoBlobStillIntact = Boolean(railImg && railImg.src.startsWith('blob:') && railImg.complete && railImg.naturalWidth === 1);
        document.querySelector('[data-testid="nav-preparation"]').click();
        const sunriseTitle = document.querySelector('[data-testid="prep-sunrise-title"]')?.textContent.trim();
        return { userRecordsPreserved, photoBlobStillIntact, sunriseTitle };
      })()`);
      assert.equal(afterReset.userRecordsPreserved, true, 'Reset Gangneung sample must preserve user personal records');
      assert.equal(afterReset.photoBlobStillIntact, true, 'Reset Gangneung sample must preserve durable IndexedDB photo blobs');
      assert.match(afterReset.sunriseTitle || '', /South End/i, 'Reset Gangneung sample must restore sample sunrise decision');

      // Start blank workspace hides Gangneung sample while allowing personal records to remain and accumulate!
      await ws.evalJs(`(() => {
        document.getElementById('desktop-options-menu').setAttribute('open', '');
        document.getElementById('desktop-empty-toggle').click();
      })()`);
      await ws.waitFor(`document.getElementById('desktop-empty-label')?.textContent.includes('Restore Gangneung sample')`, 6000);
      await ws.evalJs(`(() => {
        document.querySelector('[data-testid="nav-capture"]').click();
        document.getElementById('open-note-capture').click();
        const t = document.getElementById('note-title-input');
        const b = document.getElementById('note-body-input');
        t.value = 'Blank Mode Personal Note';
        t.dispatchEvent(new Event('input', { bubbles: true }));
        b.value = 'Saved while Gangneung sample is hidden.';
        b.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('save-note-btn').click();
      })()`);
      await ws.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim() === 'Blank Mode Personal Note'`, 6000);

      const blankFlow = await ws.evalJs(`(() => {
        const stillHiddenLabel = document.getElementById('desktop-empty-label')?.textContent.trim();
        const captureText = document.getElementById('ws-canvas').textContent;
        const railTitle = document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim();
        document.querySelector('[data-testid="nav-memories"]').click();
        const memoriesText = document.getElementById('ws-canvas').textContent;
        return {
          stillHiddenLabel,
          railTitle,
          captureHasPersonal: captureText.includes('Blank Mode Personal Note'),
          captureHidesSample: !captureText.includes('Gyeongpo sunrise without the crowd'),
          memoriesHasPersonal: memoriesText.includes('Blank Mode Personal Note') && memoriesText.includes('Blue 1'),
          memoriesHidesSample: !memoriesText.includes('Gyeongpo sunrise without the crowd') && !memoriesText.includes('Café by the sea'),
        };
      })()`);
      assert.equal(blankFlow.stillHiddenLabel, 'Restore Gangneung sample', 'Saving a note in blank mode must keep sample hidden');
      assert.equal(blankFlow.railTitle, 'Blank Mode Personal Note', 'Source viewer must show saved personal note in blank mode');
      assert.equal(blankFlow.captureHasPersonal, true, 'Capture must show personal records in blank mode');
      assert.equal(blankFlow.captureHidesSample, true, 'Capture must hide Gangneung sample in blank mode');
      assert.equal(blankFlow.memoriesHasPersonal, true, 'Memories must keep and accumulate personal records in blank mode');
      assert.equal(blankFlow.memoriesHidesSample, true, 'Memories must hide Gangneung sample in blank mode');

      // Reload confirms sample stays hidden and personal note stays visible
      await ws.goto(`${baseUrl}/workspace/?view=memories`);
      await ws.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);
      const blankAfterReload = await ws.evalJs(`(() => {
        const text = document.getElementById('ws-canvas').textContent;
        return {
          hasPersonal: text.includes('Blank Mode Personal Note'),
          hidesSample: !text.includes('Gyeongpo sunrise without the crowd'),
        };
      })()`);
      assert.equal(blankAfterReload.hasPersonal, true, 'Personal note must persist in blank mode after reload');
      assert.equal(blankAfterReload.hidesSample, true, 'Sample must stay hidden after reload');

      assert.deepEqual(ws.diagnostics.badResponses, []);
      assert.deepEqual(ws.diagnostics.consoleErrors, []);
      assert.deepEqual(ws.diagnostics.pageErrors, []);
      assert.deepEqual(ws.diagnostics.externalRequests, []);
    } finally {
      await ws.closePage();
    }

    console.log('PASS [4/4] Headless Chromium E2E checks (/, /workspace/, /workspace.html, audio seek, reduced-motion, Chrome drag, IDB photo+voice replay, two-tab merge, failed-write notice)');
  } finally {
    await browser.close();
  }
}

async function main() {
  await runBuildChecks();
  await runUnitChecks();

  const srv = createStaticServer({ distDir: DIST_DIR, host: '127.0.0.1', port: 0 });
  const { baseUrl } = await srv.start();
  try {
    await runHttpChecks(baseUrl);
    await runBrowserChecks(baseUrl);
  } finally {
    await srv.stop();
  }

  console.log('ALL VERIFICATION CHECKS PASSED.');
}

main().catch((err) => {
  console.error('VERIFICATION FAILED:', err);
  process.exit(1);
});
