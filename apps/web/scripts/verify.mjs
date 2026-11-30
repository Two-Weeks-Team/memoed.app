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
  CARMEL_GUIDE_PREVIEW,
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
// Unified chrome & retired-asset contracts shared by /, /for-judge/ and /workspace/
// ---------------------------------------------------------------------------
const HEADER_SECTION_LINKS = ['Capture', 'Memory', 'Preparation', 'Hybrid AI'];
const HEADER_SECTION_HREFS = ['/#capture', '/#memory', '/#preparation', '/#hybrid'];
const HEADER_ACTION_BUTTONS = ['Preview', 'For Judges'];
const HEADER_DESTINATIONS = [...HEADER_SECTION_LINKS, ...HEADER_ACTION_BUTTONS];
const FOOTER_SURFACES = 'Android · iOS · Chrome Extension · Web · MIT Open Source';
const UNIFIED_CHROME_ROUTES = [
  { route: '/', active: null },
  { route: '/for-judge/', active: 'For Judges' },
  { route: '/workspace/', active: 'Preview' },
];
const RETIRED_ASSET_RE = /carmel-guide-hero\.svg|pfeiffer-sign\.svg|capture-ios-original\.webp|capture-android-offline\.webp/;
const RETIRED_COPY_RE = /airplane mode/i;

function stripTags(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function anchorsIn(fragment) {
  return [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
    attrs: m[1],
    href: (m[1].match(/\bhref="([^"]*)"/) || [])[1] || '',
    label: stripTags(m[2]),
  }));
}

function assertUnifiedChromeHtml(html, route, activeLabel) {
  const expectedActive = activeLabel ? [activeLabel] : [];
  const header = html.match(/<header class="site-header"[^>]*>([\s\S]*?)<\/header>/);
  assert.ok(header, `${route} must render the unified <header class="site-header">`);
  assert.equal((html.match(/<header class="site-header"/g) || []).length, 1, `${route} must render exactly one site header`);
  assert.doesNotMatch(header[1], /github/i, `${route} header must not contain GitHub`);
  assert.doesNotMatch(header[1], /try live demo/i, `${route} header must not contain Try Live Demo`);
  assert.doesNotMatch(header[1], /header-primary-cta|nav-menu-cta|header-sep|header-divider|header-right/, `${route} header must not render removed header chrome markup`);

  const nav = header[1].match(/<nav class="site-nav" aria-label="Sections">([\s\S]*?)<\/nav>/);
  assert.ok(nav, `${route} header must contain center <nav class="site-nav" aria-label="Sections">`);
  const navLinks = anchorsIn(nav[1]);
  assert.deepEqual(navLinks.map((l) => l.label), HEADER_SECTION_LINKS, `${route} center nav must list exactly ${HEADER_SECTION_LINKS.join(' · ')}`);
  assert.deepEqual(navLinks.map((l) => l.href), HEADER_SECTION_HREFS, `${route} center nav must link to ${HEADER_SECTION_HREFS.join(', ')}`);

  const actions = header[1].match(/<div class="header-actions"[^>]*>([\s\S]*?)<details class="nav-menu"/);
  assert.ok(actions, `${route} header must contain .header-actions buttons before .nav-menu`);
  const actionButtons = anchorsIn(actions[1]);
  assert.deepEqual(actionButtons.map((l) => l.label), HEADER_ACTION_BUTTONS, `${route} header pill buttons must list exactly ${HEADER_ACTION_BUTTONS.join(' · ')}`);
  assert.ok(actionButtons.some((l) => l.label === 'Preview' && /data-testid="header-workspace-cta"/.test(l.attrs)), `${route} Preview button must preserve data-testid="header-workspace-cta"`);
  assert.ok(actionButtons.some((l) => l.label === 'For Judges' && /data-testid="nav-for-judges"/.test(l.attrs)), `${route} For Judges button must preserve data-testid="nav-for-judges"`);

  const desktopLinks = [...navLinks, ...actionButtons];
  assert.deepEqual(desktopLinks.map((l) => l.label), HEADER_DESTINATIONS, `${route} header must expose exactly ${HEADER_DESTINATIONS.join(' · ')}`);
  assert.deepEqual(
    desktopLinks.filter((l) => /aria-current="page"/.test(l.attrs)).map((l) => l.label),
    expectedActive,
    `${route} desktop header aria-current="page" mismatch`
  );

  const panel = header[1].match(/<div class="nav-menu-panel"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(panel, `${route} header must contain the mobile .nav-menu-panel`);
  assert.match(panel[1], /<hr\s*\/?>/, `${route} mobile menu must separate sections and destinations with <hr />`);
  const panelLinks = anchorsIn(panel[1]);
  assert.deepEqual(panelLinks.map((l) => l.label), HEADER_DESTINATIONS, `${route} mobile menu must mirror the 6 header links`);
  assert.deepEqual(
    panelLinks.filter((l) => /aria-current="page"/.test(l.attrs)).map((l) => l.label),
    expectedActive,
    `${route} mobile menu aria-current="page" mismatch`
  );

  const footer = html.match(/<footer class="site-footer"[^>]*>([\s\S]*?)<\/footer>/);
  assert.ok(footer, `${route} must render the unified <footer class="site-footer">`);
  assert.equal((footer[1].match(/class="footer-col\b/g) || []).length, 4, `${route} footer must keep four columns`);
  const surfaces = footer[1].match(/data-testid="footer-surfaces"[^>]*>([\s\S]*?)</);
  assert.ok(surfaces, `${route} footer must contain [data-testid="footer-surfaces"]`);
  assert.equal(stripTags(surfaces[1]), FOOTER_SURFACES, `${route} footer surfaces text must be exact`);
}

async function assertUnifiedChromeDom(page, route, activeLabel) {
  const expectedActive = activeLabel ? [activeLabel] : [];
  const chrome = await page.evalJs(`(() => {
    const header = document.querySelector('header.site-header');
    const inner = document.querySelector('header.site-header .header-inner');
    const brand = document.querySelector('header.site-header .brand');
    const navEl = document.querySelector('header.site-header .site-nav');
    const actionsEl = document.querySelector('header.site-header .header-actions');
    const footer = document.querySelector('footer.site-footer');
    const navLinks = [...document.querySelectorAll('header.site-header .site-nav a')];
    const actionBtns = [...document.querySelectorAll('header.site-header .header-actions > a.header-btn')];
    const desktopLinks = [...navLinks, ...actionBtns];
    const panelLinks = [...document.querySelectorAll('header.site-header .nav-menu-panel a')];
    const rect = header ? header.getBoundingClientRect() : null;
    const innerRect = inner ? inner.getBoundingClientRect() : null;
    const brandRect = brand ? brand.getBoundingClientRect() : null;
    const navRect = navEl ? navEl.getBoundingClientRect() : null;
    const actionsRect = actionsEl ? actionsEl.getBoundingClientRect() : null;
    const previewBtn = document.querySelector('header.site-header .header-btn-primary');
    const judgeBtn = document.querySelector('header.site-header .header-btn-secondary');
    return {
      headers: document.querySelectorAll('header.site-header').length,
      headerTop: rect ? Math.round(rect.top) : null,
      headerHeight: rect ? Math.round(rect.height) : null,
      innerDisplay: inner ? getComputedStyle(inner).display : '',
      navCenterDelta: innerRect && navRect ? Math.abs((navRect.left + navRect.width / 2) - (innerRect.left + innerRect.width / 2)) : null,
      threeZoneOrder: Boolean(brandRect && navRect && actionsRect && brandRect.right < navRect.left && navRect.right < actionsRect.left),
      headerText: header ? header.textContent.replace(/\\s+/g, ' ').trim() : '',
      nav: navLinks.map((a) => a.textContent.replace(/\\s+/g, ' ').trim()),
      actions: actionBtns.map((a) => a.textContent.replace(/\\s+/g, ' ').trim()),
      desktopCurrent: desktopLinks.filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.textContent.trim()),
      panel: panelLinks.map((a) => a.textContent.replace(/\\s+/g, ' ').trim()),
      panelCurrent: panelLinks.filter((a) => a.getAttribute('aria-current') === 'page').map((a) => a.textContent.trim()),
      previewBg: previewBtn ? getComputedStyle(previewBtn).backgroundColor : '',
      judgeBg: judgeBtn ? getComputedStyle(judgeBtn).backgroundColor : '',
      footer: Boolean(footer),
      footerSurfaces: document.querySelector('footer.site-footer [data-testid="footer-surfaces"]')?.textContent.trim() || '',
      footerCols: footer ? footer.querySelectorAll('.footer-col').length : 0,
    };
  })()`);
  assert.equal(chrome.headers, 1, `${route}: exactly one site header must render`);
  assert.equal(chrome.headerTop, 0, `${route}: site header must sit at the top of the viewport`);
  assert.equal(chrome.headerHeight, 60, `${route}: site header must be 60px tall`);
  assert.equal(chrome.innerDisplay, 'grid', `${route}: desktop header must use 3-column CSS grid`);
  assert.equal(chrome.threeZoneOrder, true, `${route}: brand, center nav, and right actions must occupy 3 separate horizontal zones`);
  assert.ok(chrome.navCenterDelta !== null && chrome.navCenterDelta <= 2, `${route}: center section nav must be optically centered (delta ${chrome.navCenterDelta}px)`);
  assert.doesNotMatch(chrome.headerText, /github/i, `${route}: header must not render GitHub`);
  assert.doesNotMatch(chrome.headerText, /try live demo/i, `${route}: header must not render Try Live Demo`);
  assert.deepEqual(chrome.nav, HEADER_SECTION_LINKS, `${route}: center section nav labels`);
  assert.deepEqual(chrome.actions, HEADER_ACTION_BUTTONS, `${route}: header pill button labels`);
  assert.deepEqual(chrome.desktopCurrent, expectedActive, `${route}: desktop header aria-current`);
  assert.deepEqual(chrome.panel, HEADER_DESTINATIONS, `${route}: mobile menu labels`);
  assert.deepEqual(chrome.panelCurrent, expectedActive, `${route}: mobile menu aria-current`);
  const INK_RGB = 'rgb(25, 29, 26)';
  const NEUTRAL_RGB = 'rgb(237, 234, 226)';
  if (route === '/for-judge/') {
    assert.equal(chrome.judgeBg, INK_RGB, `${route}: active For Judges pill must be solid dark ink`);
    assert.equal(chrome.previewBg, NEUTRAL_RGB, `${route}: inactive Preview pill must step down to warm neutral`);
  } else {
    assert.equal(chrome.previewBg, INK_RGB, `${route}: Preview pill must be solid dark ink`);
    assert.equal(chrome.judgeBg, NEUTRAL_RGB, `${route}: For Judges pill must be warm neutral`);
  }
  assert.equal(chrome.footer, true, `${route}: site footer must render`);
  assert.equal(chrome.footerCols, 4, `${route}: footer must keep four columns`);
  assert.equal(chrome.footerSurfaces, FOOTER_SURFACES, `${route}: footer surfaces text`);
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

  // Retired clipart/postage-stamp assets and "airplane mode" copy must be gone from every shipped text file
  for (const item of DEPLOY_MANIFEST) {
    assert.doesNotMatch(item.out, RETIRED_ASSET_RE, `Retired asset still listed in manifest: ${item.out}`);
    if (!/\.(?:html|css|js|mjs|json|svg)$/i.test(item.out)) continue;
    const text = fs.readFileSync(path.join(DIST_DIR, item.out), 'utf8');
    assert.doesNotMatch(text, RETIRED_ASSET_RE, `${item.out} still references a retired asset`);
    assert.doesNotMatch(text, RETIRED_COPY_RE, `${item.out} still contains "airplane mode" copy`);
  }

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

  assert.equal(CARMEL_GUIDE_PREVIEW.id, 'src-judge-carmel-guide');
  assert.equal(CARMEL_GUIDE_PREVIEW.excerpt, 'Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.');
  assert.equal(getVisitInfo(byId('src-w-carmel-guide'), st).code, 'readInfo');
  assert.equal(getVisitInfo(byId('src-w-carmel-guide'), st).canConfirm, false);
  assert.equal(byId('src-w-carmel-guide').excerpt, 'Carmel Beach is a scenic white-sand cove along Scenic Road, known for morning walks.');
  assert.equal(byId('src-w-carmel-guide').url, 'https://coastalguide.example/carmel-beach-guide');
  assert.equal(byId('src-cb-dawn').excerpt, 'Dawn at Carmel: the north end by the stairs was packed with photographers. Try the south end.');
  assert.equal(byId('src-inn-voice').excerpt, "The inn's parking was a nightmare. Next time, somewhere with real parking.");
  assert.equal(byId('src-cb-tidepools').excerpt, 'Try the south end after the point, past the tide pools.');
  assert.match(byId('src-cr-photo').confirmedVisitNote, /I went to Carmel River State Beach on August 17\./);
  assert.equal(getVisitInfo(byId('src-mt-photo'), st).code, 'othersMaterial');
  assert.equal(getVisitInfo(byId('src-pf-photo'), st).code, 'mention');
  assert.equal(getVisitInfo(byId('src-cr-photo'), st).code, 'confirmedByMe');
  assert.equal(getVisitInfo(byId('src-cb-photo'), st).code, 'photoOrVoice');
  assert.equal(getVisitInfo(byId('src-cb-photo'), st).canConfirm, true);

  const defaultPlan = buildPreparationPlan(st);
  assert.equal(defaultPlan.decisions[0].isConflict, true);
  assert.match(defaultPlan.decisions[0].title, /south end past the tide pools/i);
  assert.equal(defaultPlan.decisions[2].title, 'Book somewhere with real parking');

  st.sunriseChoice = 'read';
  assert.match(buildPreparationPlan(st).decisions[0].title, /north end by the stairs/i);

  // Reassigning the Oct 25 dawn note to Carmel River State Beach clears the Carmel Beach conflict without altering unrelated later plans
  st.corrections['src-cb-dawn'] = { placeId: 'carmelriver', updatedAt: 'Nov 24, 2026' };
  const correctedPlan = buildPreparationPlan(st);
  assert.equal(correctedPlan.decisions[0].isConflict, false);
  assert.match(correctedPlan.decisions[1].title, /reassigned dawn note/i);
  assert.equal(correctedPlan.later[0].place, 'Pfeiffer Beach · Big Sur');
  assert.equal(correctedPlan.decisions[2].title, 'Book somewhere with real parking', 'Unrelated parking item must stay untouched');

  // Search respects scope
  st.searchQuery = 'carmel';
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
  // stale Tab B (which never saw Tab A's save and never touched sunriseChoice) saves Note B + confirms Carmel Beach!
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

  // Stale Tab B saves Note B and confirms the Carmel Beach visit without touching sunriseChoice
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
  tabBState.confirmedPlaces.carmel = { dayKey: '2025-08-16', dateLabel: 'Aug 16, 2025', note: 'Confirmed in tab B.' };
  tabBState._meta.confirmedPlacesMeta.carmel = { updatedAtMs: clockMs + 510 };
  const resB = await tabBStorage.save(tabBState, createInitialState);
  assert.equal(resB.ok, true);
  assert.equal(resB.mergedFromRemote, true, 'Stale tab B save must detect and merge remote revision');

  const mergedLoaded = tabAStorage.loadSync(createInitialState()).state;
  const userIds = mergedLoaded.sources.filter((s) => s.isUserCapture).map((s) => s.id);
  assert.ok(userIds.includes('src-user-note-a'), 'Tab A personal record must survive stale Tab B save');
  assert.ok(userIds.includes('src-user-note-b'), 'Tab B personal record must be saved');
  assert.equal(mergedLoaded.sunriseChoice, 'read', 'Tab A manual sunrise choice must survive stale Tab B save');
  assert.ok(mergedLoaded.confirmedPlaces.carmel, 'Tab B confirmed visit must survive merge');

  // Reset Carmel sample restores sample state (sunriseChoice, sample confirmations, sample removals)
  // while preserving the user's own personal records!
  const resetRes = await tabAStorage.resetSample(tabAState, createInitialState);
  assert.equal(resetRes.ok, true);
  const preResetSnap = serializeWorkspaceState(tabBState, tickNow);
  const postResetSnap = JSON.parse(sharedStorageMap.get(STORAGE_KEY));
  const mergedAfterReset = mergeWorkspaceSnapshots(postResetSnap, preResetSnap, tickNow);
  assert.equal(mergedAfterReset.sunriseChoice, 'mine', 'Sample sunriseChoice must reset to default and not resurrect from stale tab');
  assert.equal(Boolean(mergedAfterReset.confirmedPlaces.carmel), false, 'Sample visit confirmation must reset');
  assert.equal(mergedAfterReset.userSources.length, 2, 'Reset Carmel sample must preserve user-captured personal records');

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
  assert.match(rootHtml, /id="film-play"/);
  assert.match(rootHtml, /\/assets\/images\/hero-video-poster\.webp/);
  assert.match(rootHtml, /youtu\.be\/QgEnE1_rjAY/);
  assert.match(rootHtml, /Android · iOS · Chrome Extension · Web · MIT Open Source/);
  assert.doesNotMatch(rootHtml, /desktop/i);

  const judgeRes = await fetch(`${baseUrl}/for-judge/`);
  assert.equal(judgeRes.status, 200);
  const judgeHtml = await judgeRes.text();
  for (const needle of ['https://youtu.be/QgEnE1_rjAY', 'https://github.com/Two-Weeks-Team/memoed.app', 'https://memoed.app/demo/', '/workspace/', 'https://memoed-app-20261125.web.app/']) {
    assert.ok(judgeHtml.includes(needle), `/for-judge/ must link ${needle}`);
  }
  assert.doesNotMatch(judgeHtml, /desktop|macos|windows/i);
  assert.match(judgeHtml, /<link rel="stylesheet" href="\/shared-chrome\.css" \/>\s*<link rel="stylesheet" href="\/for-judge\/judge\.css" \/>/, '/for-judge/ must load shared-chrome.css then judge.css');
  assert.doesNotMatch(judgeHtml, /\/landing\.css/, '/for-judge/ must not depend on landing.css');
  for (const testid of ['film-facade', 'film-play', 'judge-youtube', 'judge-surfaces', 'judge-link-video', 'judge-link-repo', 'judge-link-demo', 'judge-link-workspace', 'judge-link-firebase', 'verify-on-device', 'verify-cloud', 'verify-rust', 'footer-surfaces']) {
    assert.ok(judgeHtml.includes(`data-testid="${testid}"`), `/for-judge/ must keep data-testid="${testid}"`);
  }
  assert.doesNotMatch(judgeHtml, /class="film-button"/, '/for-judge/ must not render the dead-center film button');
  assert.match(judgeHtml, /class="film-cta-pill"/, '/for-judge/ must use the lower-left film play pill');
  const judgeNoSlash = await fetch(`${baseUrl}/for-judge`, { redirect: 'manual' });
  assert.equal(judgeNoSlash.status, 308);
  assert.equal(judgeNoSlash.headers.get('location'), '/for-judge/');

  const wsRes = await fetch(`${baseUrl}/workspace/`);
  assert.equal(wsRes.status, 200);
  const wsHtml = await wsRes.text();
  assert.match(wsHtml, /\/workspace\/workspace\.js/);
  assert.ok(
    wsHtml.indexOf('href="/shared-chrome.css"') > -1 && wsHtml.indexOf('href="/shared-chrome.css"') < wsHtml.indexOf('href="/workspace/workspace.css"'),
    '/workspace/ must load shared-chrome.css before workspace.css'
  );
  assert.doesNotMatch(wsHtml, /desktop|macos|windows/i);
  assert.doesNotMatch(wsHtml, /data-brand-mark|class="brand-wordmark"/, '/workspace/ must not duplicate the brand inside workspace chrome');

  // Unified header (identical 4 destinations, correct aria-current) and four-column footer on all three pages
  const chromeHtml = { '/': rootHtml, '/for-judge/': judgeHtml, '/workspace/': wsHtml };
  for (const { route, active } of UNIFIED_CHROME_ROUTES) {
    const html = chromeHtml[route];
    assertUnifiedChromeHtml(html, route, active);
    assert.doesNotMatch(html, RETIRED_ASSET_RE, `${route} must not reference retired assets`);
    assert.doesNotMatch(html, RETIRED_COPY_RE, `${route} must not mention airplane mode`);
  }
  const normalizeHeader = (html) =>
    html.match(/<header class="site-header"[\s\S]*?<\/header>/)[0].replace(/\s+aria-current="page"/g, '').replace(/\s+/g, ' ');
  assert.equal(normalizeHeader(judgeHtml), normalizeHeader(rootHtml), '/for-judge/ header markup must match / apart from aria-current');
  assert.equal(normalizeHeader(wsHtml), normalizeHeader(rootHtml), '/workspace/ header markup must match / apart from aria-current');

  // Canonical trailing slash redirect for /workspace
  const noSlash = await fetch(`${baseUrl}/workspace?view=memories`, { redirect: 'manual' });
  assert.equal(noSlash.status, 308);
  assert.equal(noSlash.headers.get('location'), '/workspace/?view=memories');

  // Compatibility redirect at /workspace.html
  const compat = await fetch(`${baseUrl}/workspace.html?view=preparation&open=src-cb-dawn`);
  assert.equal(compat.status, 200);
  assert.match(await compat.text(), /\/workspace\//);

  // HTTP Range check for the sample MP4 clip
  const rangeRes = await fetch(`${baseUrl}/media/carmel-beach-0816-waves.mp4`, {
    headers: { Range: 'bytes=0-1023' },
  });
  assert.equal(rangeRes.status, 206);
  const chunk = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(chunk.byteLength, 1024);
  assert.equal(chunk.subarray(4, 8).toString('ascii'), 'ftyp');

  // Non-public / non-existent files must 404 (with branded 404 page)
  for (const missingPath of ['/nonexistent-page', '/wrangler.jsonc', '/tests/browser.mjs', '/package.json', '/package-lock.json']) {
    const r = await fetch(`${baseUrl}${missingPath}`);
    assert.equal(r.status, 404, `Expected 404 for ${missingPath}, got ${r.status}`);
  }

  console.log(`PASS [3/4] Static HTTP route, /for-judge/, Range 206, compatibility redirect, and 404 isolation checks (${DEPLOY_MANIFEST.length} assets)`);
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
    // --- 4A: Landing (/) viewports, Carmel highlighter, Memory answers, correction, film facade ---
    const landing = await browser.openPage();
    try {
      await landing.setViewport(1440, 900, false);
      await landing.goto(`${baseUrl}/`);
      await landing.waitFor(`document.querySelector('#mem-answer .answer-title') !== null`);

      for (const [w, h, mob] of [
        [1440, 900, false],
        [390, 844, true],
        [320, 568, true],
      ]) {
        await landing.setViewport(w, h, mob);
        await sleep(100);
        const layout = await landing.evalJs(`(async () => {
          document.querySelectorAll('img[loading="lazy"]').forEach((img) => { img.loading = 'eager'; });
          await Promise.all([...document.images].map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; setTimeout(r, 4000); })));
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

      // Copy & compliance: Carmel story, four qualifying surfaces, honest illustrative labels
      const copy = await landing.evalJs(`({
        url: document.querySelector('[data-testid="browser-url"]').textContent.trim(),
        title: document.querySelector('.article-title').textContent.trim(),
        pill: document.querySelector('[data-testid="hero-pill"]').textContent.replace(/\\s+/g, ' ').trim(),
        footer: document.querySelector('[data-testid="footer-surfaces"]').textContent.trim(),
        text: document.body.innerText,
      })`);
      assert.equal(copy.url, 'coastalguide.example/carmel-beach-guide');
      assert.equal(copy.title, 'Carmel Beach Guide');
      assert.match(copy.pill, /Firebase AI Logic · On-device first\. Cloud with consent\./);
      assert.equal(copy.footer, 'Android · iOS · Chrome Extension · Web · MIT Open Source');
      assert.doesNotMatch(copy.text, /desktop|macos|windows/i);
      assert.doesNotMatch(copy.text, RETIRED_COPY_RE, 'Landing copy must not mention airplane mode');
      await assertUnifiedChromeDom(landing, '/', null);

      // Clicking /#capture on / smooth-scrolls to #capture without full page reload
      await landing.evalJs(`(() => {
        window.__noReloadToken = 'still-same-doc';
        document.querySelector('header.site-header .site-nav a[href="/#capture"]').click();
      })()`);
      await landing.waitFor(`window.location.hash === '#capture' && window.scrollY > 100`);
      assert.equal(await landing.evalJs(`window.__noReloadToken`), 'still-same-doc', 'In-page /#capture click must not reload /');
      await landing.evalJs(`(() => {
        history.replaceState(null, '', '/');
        window.scrollTo({ top: 0, behavior: 'instant' });
      })()`);

      // Chrome highlighter: starts 0 saved -> exact dragged substring saved as Saved reading -> removed
      const clipRes = await landing.evalJs(`(() => {
        const initialCount = document.getElementById('clip-count').textContent.trim();
        const span = document.querySelector('[data-sentence="s1"]');
        const textNode = span.firstChild;
        const phrase = 'north end by the stairs';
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
        const item = document.querySelector('[data-testid="saved-clip-item"]');
        const savedQuote = item?.querySelector('blockquote')?.textContent.trim();
        const savedTag = item?.querySelector('.tag')?.textContent.trim();
        document.querySelector('.clip-remove-btn')?.click();
        const afterRemove = document.getElementById('clip-count').textContent.trim();
        return { initialCount, savedCount, savedQuote, savedTag, afterRemove };
      })()`);
      assert.equal(clipRes.initialCount, '0 saved');
      assert.equal(clipRes.savedCount, '1 saved');
      assert.equal(clipRes.savedQuote, '“north end by the stairs”');
      assert.equal(clipRes.savedTag, 'Saved reading');
      assert.equal(clipRes.afterRemove, '0 saved');

      // Memory answers: Your record vs Saved reading, excluded sign, honest illustrative scenarios
      const askRes = await landing.evalJs(`(() => {
        const out = {};
        for (const q of ['beach', 'parking', 'gate', 'milo']) {
          document.querySelector('[data-q="' + q + '"]').click();
          const a = document.getElementById('mem-answer');
          out[q] = {
            record: a.querySelector('[data-testid="ans-your-record"]')?.textContent.replace(/\\s+/g, ' ') || '',
            reading: a.querySelector('[data-testid="ans-saved-reading"]')?.textContent.replace(/\\s+/g, ' ') || '',
            excluded: a.querySelector('[data-testid="ans-excluded"]')?.textContent.replace(/\\s+/g, ' ') || '',
            label: a.querySelector('[data-testid="answer-illustrative"]')?.textContent.trim() || '',
            text: a.textContent.replace(/\\s+/g, ' '),
            original: a.querySelector('[data-testid="ans-view-original"]')?.getAttribute('href') || '',
          };
        }
        document.querySelector('[data-q="beach"]').click();
        return out;
      })()`);
      assert.match(askRes.beach.record, /Dawn at Carmel: the north end by the stairs was packed with photographers\. Try the south end\./);
      assert.match(askRes.beach.reading, /Carmel Beach Guide/);
      assert.match(askRes.beach.reading, /not a confirmed visit/);
      assert.match(askRes.beach.excluded, /Pfeiffer Beach sign/);
      assert.equal(askRes.beach.original, '/workspace/?preview=1&view=memories&open=src-cb-dawn');
      assert.match(askRes.parking.record, /The inn’s parking was a nightmare\. Next time, somewhere with real parking\./);
      assert.equal(askRes.parking.original, '/workspace/?preview=1&view=memories&open=src-inn-voice');
      assert.equal(askRes.gate.label, 'Illustrative offline scenario');
      assert.match(askRes.gate.text, /#4829\*/);
      assert.match(askRes.gate.text, /Zero network egress/);
      assert.match(askRes.milo.label, /^Illustrative scenario/);
      assert.match(askRes.milo.text, /12\.5 mg/);

      // Non-destructive correction: only the Carmel dawn item needs review; parking stays untouched; hash unchanged
      await landing.waitFor(`/[0-9a-f]{8}…/.test(document.getElementById('fix-hash').textContent)`);
      const hashBefore = await landing.evalJs(`document.getElementById('fix-hash').textContent.slice(0, 15)`);
      await landing.evalJs(`document.getElementById('fix-apply').click()`);
      await landing.waitFor(`document.getElementById('fix-hash').textContent.includes('unchanged')`);
      const fixRes = await landing.evalJs(`({
        dawn: document.getElementById('prep-dawn-status').textContent.trim(),
        parking: document.getElementById('prep-parking-status').textContent.trim(),
        raw: document.getElementById('fix-raw').textContent,
        hash: document.getElementById('fix-hash').textContent.slice(0, 15),
        entry: !document.getElementById('fix-entry').hidden,
      })`);
      assert.equal(fixRes.dawn, 'Needs review');
      assert.equal(fixRes.parking, 'Untouched');
      assert.match(fixRes.raw, /caramel Beach/, 'Raw original must stay verbatim after correction');
      assert.equal(fixRes.hash, hashBefore, 'Protected original hash must not change');
      assert.equal(fixRes.entry, true);
      await landing.evalJs(`document.getElementById('fix-undo').click()`);
      assert.equal(await landing.evalJs(`document.getElementById('prep-dawn-status').textContent.trim()`), 'Your record leads');

      // Every landing deep-link into /workspace/ must open its exact record
      const deepLinks = await landing.evalJs(`[...new Set([...document.querySelectorAll('a[href*="open="]')].map(a => a.getAttribute('href')))]`);
      assert.ok(deepLinks.length >= 5, 'Expected several workspace deep-links on the landing');
      const st = createInitialState();
      for (const href of deepLinks) {
        const id = new URL(href, baseUrl).searchParams.get('open');
        assert.ok(st.sources.some((s) => s.id === id), `Landing deep-link ${href} points at unknown record ${id}`);
      }

      assert.deepEqual(landing.diagnostics.badResponses, []);
      assert.deepEqual(landing.diagnostics.consoleErrors, []);
      assert.deepEqual(landing.diagnostics.pageErrors, []);
      assert.deepEqual(landing.diagnostics.externalRequests, [], 'No third-party request may happen before the film is played');

      // Film facade swaps to the privacy-enhanced YouTube embed only on click
      const film = await landing.evalJs(`(() => {
        document.getElementById('film-play').click();
        const f = document.querySelector('.film-embed');
        return { state: document.getElementById('film').dataset.state, src: f?.src || '', rp: f?.referrerPolicy || '' };
      })()`);
      assert.equal(film.state, 'playing');
      assert.match(film.src, /^https:\/\/www\.youtube-nocookie\.com\/embed\/QgEnE1_rjAY\?autoplay=1/);
      assert.equal(film.rp, 'strict-origin-when-cross-origin');
    } finally {
      await landing.closePage();
    }

    // --- 4B: Deep-link opening in /workspace/ + 320px reduced-motion landing ---
    const deep = await browser.openPage();
    try {
      await deep.setViewport(1440, 900, false);
      for (const [id, title] of [
        ['src-cb-dawn', 'Dawn voice note at the beach'],
        ['src-w-carmel-guide', 'Carmel Beach Guide'],
        ['src-inn-voice', 'Voice note at the inn'],
        ['src-pf-photo', 'Pfeiffer Beach sign (imported)'],
      ]) {
        await deep.goto(`${baseUrl}/workspace/?preview=1&view=preparation&open=${id}`);
        await deep.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);
        assert.equal(await deep.evalJs(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim()`), title);
      }
      const wsText = await deep.evalJs(`document.body.innerText`);
      assert.match(wsText, /Carmel this weekend/);
      assert.doesNotMatch(wsText, /desktop|macos|windows/i);
      assert.doesNotMatch(wsText, RETIRED_COPY_RE, 'Workspace copy must not mention airplane mode');
      await assertUnifiedChromeDom(deep, '/workspace/', 'Preview');
      const wsChrome = await deep.evalJs(`(() => {
        window.scrollTo({ top: 0, behavior: 'instant' });
        const rail = document.querySelector('.ws-nav-rail');
        const railRect = rail ? rail.getBoundingClientRect() : null;
        return {
          railTop: railRect ? Math.round(railRect.top) : null,
          railBrand: Boolean(document.querySelector('.ws-nav-rail .brand-lockup, .ws-nav-rail [data-brand-mark]')),
          railKicker: document.querySelector('.ws-nav-kicker')?.textContent.trim() || '',
          footerAfterShell: Boolean(document.querySelector('#ws-shell ~ footer.site-footer')),
        };
      })()`);
      assert.equal(wsChrome.railTop, 60, 'Workspace nav rail must sit directly below the 60px site header');
      assert.equal(wsChrome.railBrand, false, 'Workspace nav rail must not duplicate the Memoed brand');
      assert.match(wsChrome.railKicker, /local workspace/i);
      assert.equal(wsChrome.footerAfterShell, true, 'Workspace footer must render below .ws-shell');

      // Memories feed photography spans the full card width; Your record badges are emerald, not cobalt
      await deep.goto(`${baseUrl}/workspace/?preview=1&view=memories`);
      await deep.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);
      const feedMedia = await deep.evalJs(`(async () => {
        const frames = [...document.querySelectorAll('#ws-canvas .feed-photo-frame, #ws-canvas .feed-media')];
        const imgs = frames.map((f) => f.querySelector('img')).filter(Boolean);
        imgs.forEach((img) => { img.loading = 'eager'; });
        await Promise.all(imgs.map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; setTimeout(r, 4000); })));
        const widths = frames.map((f) => {
          const row = f.closest('.feed-row, .feed-reading-card') || f.parentElement;
          const cs = getComputedStyle(row);
          const inner = row.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
          return { frame: Math.round(f.getBoundingClientRect().width), inner: Math.round(inner) };
        });
        const srcs = imgs.map((i) => i.getAttribute('src'));
        const broken = imgs.filter((i) => !i.complete || i.naturalWidth === 0).map((i) => i.getAttribute('src'));
        const lived = document.querySelector('.badge-lived');
        const probe = document.createElement('span');
        probe.className = 'badge badge-lived';
        document.body.appendChild(probe);
        const livedColor = getComputedStyle(lived || probe).color;
        probe.remove();
        return { count: frames.length, widths, srcs, broken, livedColor };
      })()`);
      assert.ok(feedMedia.count >= 3, 'Memories feed must render sample photography');
      for (const w of feedMedia.widths) {
        assert.ok(Math.abs(w.frame - w.inner) <= 2, `Feed media must span the full card width (frame ${w.frame}px vs card ${w.inner}px)`);
      }
      assert.deepEqual(feedMedia.broken, [], `Broken workspace feed images: ${feedMedia.broken.join(', ')}`);
      for (const src of feedMedia.srcs) {
        assert.doesNotMatch(src, /\.svg$/i, `Workspace feed must not render SVG scene clipart (${src})`);
        assert.doesNotMatch(src, RETIRED_ASSET_RE);
      }
      assert.equal(feedMedia.livedColor, 'rgb(31, 107, 67)', 'Your record badges must use Memoed emerald green');

      await deep.setViewport(320, 568, true);
      await deep.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
      await deep.goto(`${baseUrl}/`);
      const fold = await deep.evalJs(`({
        scrollWidth: document.documentElement.scrollWidth,
        filmTop: document.getElementById('film-play').getBoundingClientRect().top,
      })`);
      assert.equal(fold.scrollWidth, 320);
      assert.ok(fold.filmTop > 0);
      assert.deepEqual(deep.diagnostics.pageErrors, []);
      assert.deepEqual(deep.diagnostics.badResponses, []);
    } finally {
      await deep.closePage();
    }

    // --- 4C: Workspace Compat Redirect, Durable Photo & Recorded Voice Reload Playback, Multi-Tab Merge, Write Failure ---
    const ws = await browser.openPage();
    try {
      await ws.setViewport(1440, 900, false);
      await ws.goto(`${baseUrl}/workspace.html?view=preparation&open=src-cb-dawn`);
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
        const file = new File([bin], 'point-lobos.png', { type: 'image/png' });
        const input = document.getElementById('photo-file-input');
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise(r => setTimeout(r, 120));
        const cap = document.getElementById('photo-caption-input');
        cap.value = 'Point Lobos dawn photo';
        cap.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('save-photo-btn').click();
      })()`);
      await ws.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim() === 'Point Lobos dawn photo'`);

      // Reload /workspace/?view=memories and verify BOTH recorded voice audio AND uploaded photo rehydrate & play/render!
      await ws.goto(`${baseUrl}/workspace/?view=memories`);
      await ws.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);

      const durableMediaCheck = await ws.evalJs(`(async () => {
        const rows = [...document.querySelectorAll('.feed-row')];
        const photoRow = rows.find(r => r.textContent.includes('Point Lobos dawn photo'));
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
        await ws.waitFor(`/north end/i.test(document.querySelector('[data-testid="prep-sunrise-title"]')?.textContent || '')`);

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
        assert.match(twoTabResult.sunriseTitle || '', /north end by the stairs/i, 'Manual sunriseChoice must survive stale tab save');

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

      // Reset Carmel sample restores sample dawn choice & sample items while preserving user's own captures & media!
      await ws.evalJs(`(() => {
        document.getElementById('rail-options-menu').setAttribute('open', '');
        document.getElementById('reset-sample-btn').click();
      })()`);
      await ws.waitFor(`document.getElementById('toast-text')?.textContent.includes('reset')`, 6000);
      await ws.goto(`${baseUrl}/workspace/?view=memories`);
      await ws.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);
      const afterReset = await ws.evalJs(`(async () => {
        const text = document.getElementById('ws-canvas').textContent;
        const userRecordsPreserved =
          text.includes('Blue 1') && text.includes('Green 1') && text.includes('Point Lobos dawn photo');
        const photoRow = [...document.querySelectorAll('.feed-row')].find(r => r.textContent.includes('Point Lobos dawn photo'));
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
      assert.equal(afterReset.userRecordsPreserved, true, 'Reset Carmel sample must preserve user personal records');
      assert.equal(afterReset.photoBlobStillIntact, true, 'Reset Carmel sample must preserve durable IndexedDB photo blobs');
      assert.match(afterReset.sunriseTitle || '', /south end/i, 'Reset Carmel sample must restore sample dawn decision');

      // Start blank workspace hides the Carmel sample while allowing personal records to remain and accumulate!
      await ws.evalJs(`(() => {
        document.getElementById('rail-options-menu').setAttribute('open', '');
        document.getElementById('rail-empty-toggle').click();
      })()`);
      await ws.waitFor(`document.getElementById('rail-empty-label')?.textContent.includes('Restore Carmel sample')`, 6000);
      await ws.evalJs(`(() => {
        document.querySelector('[data-testid="nav-capture"]').click();
        document.getElementById('open-note-capture').click();
        const t = document.getElementById('note-title-input');
        const b = document.getElementById('note-body-input');
        t.value = 'Blank Mode Personal Note';
        t.dispatchEvent(new Event('input', { bubbles: true }));
        b.value = 'Saved while the Carmel sample is hidden.';
        b.dispatchEvent(new Event('input', { bubbles: true }));
        document.getElementById('save-note-btn').click();
      })()`);
      await ws.waitFor(`document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim() === 'Blank Mode Personal Note'`, 6000);

      const blankFlow = await ws.evalJs(`(() => {
        const stillHiddenLabel = document.getElementById('rail-empty-label')?.textContent.trim();
        const captureText = document.getElementById('ws-canvas').textContent;
        const railTitle = document.querySelector('[data-testid="rail-source-title"]')?.textContent.trim();
        document.querySelector('[data-testid="nav-memories"]').click();
        const memoriesText = document.getElementById('ws-canvas').textContent;
        return {
          stillHiddenLabel,
          railTitle,
          captureHasPersonal: captureText.includes('Blank Mode Personal Note'),
          captureHidesSample: !captureText.includes('Carmel Beach Guide'),
          memoriesHasPersonal: memoriesText.includes('Blank Mode Personal Note') && memoriesText.includes('Blue 1'),
          memoriesHidesSample: !memoriesText.includes('Carmel Beach Guide') && !memoriesText.includes('Lookout deck above the beach'),
        };
      })()`);
      assert.equal(blankFlow.stillHiddenLabel, 'Restore Carmel sample', 'Saving a note in blank mode must keep sample hidden');
      assert.equal(blankFlow.railTitle, 'Blank Mode Personal Note', 'Source viewer must show saved personal note in blank mode');
      assert.equal(blankFlow.captureHasPersonal, true, 'Capture must show personal records in blank mode');
      assert.equal(blankFlow.captureHidesSample, true, 'Capture must hide the Carmel sample in blank mode');
      assert.equal(blankFlow.memoriesHasPersonal, true, 'Memories must keep and accumulate personal records in blank mode');
      assert.equal(blankFlow.memoriesHidesSample, true, 'Memories must hide the Carmel sample in blank mode');

      // Reload confirms sample stays hidden and personal note stays visible
      await ws.goto(`${baseUrl}/workspace/?view=memories`);
      await ws.waitFor(`document.documentElement.dataset.workspaceReady === 'true'`);
      const blankAfterReload = await ws.evalJs(`(() => {
        const text = document.getElementById('ws-canvas').textContent;
        return {
          hasPersonal: text.includes('Blank Mode Personal Note'),
          hidesSample: !text.includes('Carmel Beach Guide'),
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

    // --- 4D: /for-judge/ unified chrome, layout, menu, and click-only film facade ---
    const judge = await browser.openPage();
    try {
      await judge.setViewport(1440, 900, false);
      await judge.goto(`${baseUrl}/for-judge/`);
      for (const [w, h, mob] of [
        [1440, 900, false],
        [390, 844, true],
        [320, 568, true],
      ]) {
        await judge.setViewport(w, h, mob);
        await sleep(100);
        const layout = await judge.evalJs(`(async () => {
          await Promise.all([...document.images].map((img) => img.complete ? null : new Promise((r) => { img.onload = img.onerror = r; setTimeout(r, 4000); })));
          const broken = [...document.images].filter((img) => img.getBoundingClientRect().width > 0 && (!img.complete || img.naturalWidth === 0)).map((i) => i.src);
          const pill = document.querySelector('#film-play .film-cta-pill')?.getBoundingClientRect();
          const meta = document.querySelector('#film-play .film-meta-pill')?.getBoundingClientRect();
          const frame = document.getElementById('film-frame').getBoundingClientRect();
          return {
            overflowX: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            broken,
            pillInLowerLeft: Boolean(pill) && pill.left - frame.left < frame.width * 0.25 && frame.bottom - pill.bottom < frame.height * 0.2,
            pillMetaOverlap: Boolean(pill && meta) && !(pill.right <= meta.left || meta.right <= pill.left || pill.bottom <= meta.top || meta.bottom <= pill.top),
          };
        })()`);
        assert.equal(layout.overflowX, 0, `/for-judge/ horizontal overflow at ${w}px: ${layout.overflowX}`);
        assert.deepEqual(layout.broken, [], `/for-judge/ broken images at ${w}px: ${layout.broken.join(', ')}`);
        assert.equal(layout.pillInLowerLeft, true, `/for-judge/ play pill must sit in the lower-left of the film at ${w}px`);
        assert.equal(layout.pillMetaOverlap, false, `/for-judge/ play pill and metadata pill must not collide at ${w}px`);
      }

      await judge.setViewport(1440, 900, false);
      await sleep(100);
      await assertUnifiedChromeDom(judge, '/for-judge/', 'For Judges');
      const judgeCopy = await judge.evalJs(`(() => {
        const caption = document.querySelector('#film .film-caption').getBoundingClientRect();
        const links = [...document.querySelectorAll('.judge-links .judge-link')];
        const lastLink = links[links.length - 1].getBoundingClientRect();
        const cards = [...document.querySelectorAll('.install-card')];
        const foots = cards.map((c) => Math.round(c.querySelector('.install-foot').getBoundingClientRect().bottom));
        return {
          text: document.body.innerText,
          linkCount: links.length,
          flushDelta: Math.round(Math.abs(lastLink.bottom - caption.bottom)),
          badges: [...document.querySelectorAll('.install-badge')].map((b) => b.textContent.replace(/\\s+/g, ' ').trim()),
          footSpread: Math.max(...foots) - Math.min(...foots),
        };
      })()`);
      assert.doesNotMatch(judgeCopy.text, /desktop|macos|windows/i);
      assert.doesNotMatch(judgeCopy.text, RETIRED_COPY_RE);
      assert.equal(judgeCopy.linkCount, 5, '/for-judge/ must keep five submission links');
      assert.ok(judgeCopy.flushDelta <= 4, `/for-judge/ submission links must finish flush with the film caption (delta ${judgeCopy.flushDelta}px)`);
      assert.deepEqual(judgeCopy.badges, ['01 · Android', '02 · iOS', '03 · Chrome Extension', '04 · Web']);
      assert.ok(judgeCopy.footSpread <= 2, `/for-judge/ install card guide links must align across the bottom edge (spread ${judgeCopy.footSpread}px)`);

      // Shared header menu closes on Escape and outside click (narrow viewport)
      await judge.setViewport(390, 844, true);
      await sleep(80);
      const menu = await judge.evalJs(`(() => {
        const m = document.getElementById('nav-menu');
        m.setAttribute('open', '');
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        const afterEscape = m.open;
        m.setAttribute('open', '');
        document.querySelector('.judge-title').click();
        return { afterEscape, afterOutside: m.open };
      })()`);
      assert.equal(menu.afterEscape, false, '/for-judge/ nav menu must close on Escape');
      assert.equal(menu.afterOutside, false, '/for-judge/ nav menu must close on outside click');
      await judge.setViewport(1440, 900, false);

      assert.deepEqual(judge.diagnostics.badResponses, []);
      assert.deepEqual(judge.diagnostics.consoleErrors, []);
      assert.deepEqual(judge.diagnostics.pageErrors, []);
      assert.deepEqual(judge.diagnostics.externalRequests, [], '/for-judge/ must make no third-party request before the film is played');

      const judgeFilm = await judge.evalJs(`(() => {
        document.getElementById('film-play').click();
        const f = document.querySelector('.film-embed');
        return { state: document.getElementById('film').dataset.state, src: f?.src || '', rp: f?.referrerPolicy || '' };
      })()`);
      assert.equal(judgeFilm.state, 'playing');
      assert.match(judgeFilm.src, /^https:\/\/www\.youtube-nocookie\.com\/embed\/QgEnE1_rjAY\?autoplay=1/);
      assert.equal(judgeFilm.rp, 'strict-origin-when-cross-origin');
    } finally {
      await judge.closePage();
    }

    console.log('PASS [4/4] Headless Chromium E2E checks (/, /for-judge/ layout+film, unified header/footer, /workspace/ deep-links + feed media, Carmel highlighter, memory answers, correction, film facade, IDB photo+voice replay, two-tab merge, failed-write notice)');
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
