import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { enterJudge } from './judge-session.mjs';

const base = new URL(process.argv[2] || 'http://127.0.0.1:8787/');
const browser = await chromium.launch({
  channel: 'chromium',
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const failures = [];

function watch(page) {
  page.on('pageerror', error => failures.push(error.message));
  page.on('response', response => {
    if (response.url().startsWith(base.origin + '/') && response.status() >= 400) {
      failures.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
  await enterJudge(context, base);
  const page = await context.newPage();
  watch(page);
  await page.goto(base.href);
  await page.getByTestId('film-play').waitFor();
  const assertHeader = async (expectedActive) => {
    const expected = expectedActive ? [expectedActive] : [];
    const headerState = await page.evaluate(() => {
      const header = document.querySelector('header.site-header');
      const nav = [...document.querySelectorAll('header.site-header .site-nav a')];
      const actions = [...document.querySelectorAll('header.site-header .header-actions > a.header-btn')];
      const desktop = [...nav, ...actions];
      const panel = [...document.querySelectorAll('header.site-header .nav-menu-panel a')];
      return {
        text: header?.textContent?.replace(/\s+/g, ' ').trim() || '',
        nav: nav.map(el => el.textContent.trim()),
        actions: actions.map(el => el.textContent.trim()),
        desktopActive: desktop.filter(el => el.getAttribute('aria-current') === 'page').map(el => el.textContent.trim()),
        panel: panel.map(el => el.textContent.trim()),
        panelActive: panel.filter(el => el.getAttribute('aria-current') === 'page').map(el => el.textContent.trim()),
      };
    });
    assert.deepEqual(headerState.nav, ['Capture', 'Memory', 'Preparation', 'Hybrid AI']);
    assert.deepEqual(headerState.actions, ['Preview', 'For Judges']);
    assert.deepEqual(headerState.desktopActive, expected);
    assert.deepEqual(headerState.panel, ['Capture', 'Memory', 'Preparation', 'Hybrid AI', 'Preview', 'For Judges']);
    assert.deepEqual(headerState.panelActive, expected);
    assert.doesNotMatch(headerState.text, /github/i);
    assert.doesNotMatch(headerState.text, /try live demo/i);
  };
  await assertHeader(null);
  assert.equal(await page.locator('.browser-url').innerText(), 'coastalguide.example/carmel-beach-guide');
  assert.equal(await page.getByTestId('footer-surfaces').innerText(), 'Android · iOS · Chrome Extension · Web · MIT Open Source');

  const paragraph = page.locator('p.article-p[data-para="¶3"]');
  await paragraph.scrollIntoViewIfNeeded();
  const selection = await paragraph.evaluate(element => {
    const text = element.firstChild;
    const start = text.textContent.indexOf('Parking on Scenic');
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + 28);
    const rect = range.getClientRects()[0];
    return { x: rect.left + 0.3, end: rect.right - 1.4, y: rect.top + rect.height / 2 };
  });
  await page.mouse.move(selection.x, selection.y);
  await page.mouse.down();
  await page.mouse.move(selection.end, selection.y, { steps: 16 });
  await page.mouse.up();
  const selected = await page.evaluate(() => getSelection().toString().trim());
  assert.ok(selected.startsWith('Parking on Scenic') && selected.length <= 28);
  await page.locator('#clip-save-btn').click();
  const savedExcerpt = await page.locator('#clip-list blockquote').first().textContent();
  assert.equal(savedExcerpt.replace(/^[“"]|[”"]$/g, '').trim(), selected);

  assert.match(await page.locator('#clip-list .tag').first().innerText(), /Saved reading/);

  await page.locator('[data-q="beach"]').click();
  assert.match(await page.getByTestId('ans-saved-reading').innerText(), /not a confirmed visit/i);
  assert.match(await page.getByTestId('ans-excluded').innerText(), /Pfeiffer Beach sign/);
  await page.locator('[data-q="gate"]').click();
  assert.equal(await page.getByTestId('answer-illustrative').textContent(), 'Illustrative offline scenario');
  await page.locator('[data-q="milo"]').click();
  assert.match(await page.getByTestId('answer-illustrative').textContent(), /^Illustrative scenario/);
  await page.getByTestId('fix-apply').click();
  assert.equal(await page.getByTestId('prep-dawn-status').innerText(), 'Needs review');
  assert.equal(await page.getByTestId('prep-parking-status').innerText(), 'Untouched');
  for (const quote of ['[data-testid="prep-card-dawn"] blockquote', '[data-testid="prep-card-parking"] blockquote']) {
    assert.ok((await page.locator(quote).first().textContent()).trim());
  }
  await page.getByTestId('fix-undo').click();

  await page.goto(new URL('for-judge/', base).href);
  await assertHeader('For Judges');
  assert.match(await page.getByTestId('judge-surfaces').innerText(), /Android[\s\S]*iOS[\s\S]*Chrome Extension[\s\S]*Web/);
  await page.goto(new URL('workspace/?preview=1&view=preparation&open=src-cb-dawn', base).href);
  await assertHeader('Preview');
  await page.getByTestId('rail-source-title').filter({ hasText: 'Dawn voice note at the beach' }).waitFor();
  await page.goto(base.href);

  await page.getByTestId('header-workspace-cta').click();
  assert.equal(new URL(page.url()).pathname.replace(/\/$/, ''), '/workspace');
  await page.getByTestId('capture-note-btn').click();
  const note = 'Pack the blue trail map';
  await page.locator('#note-title-input').fill(note);
  await page.getByTestId('note-body-input').fill('The original is in the front pocket.');
  await page.getByTestId('save-note-btn').click();
  await page.getByTestId('rail-source-title').filter({ hasText: note }).waitFor();
  await page.reload();
  await page.getByTestId('nav-memories').filter({ visible: true }).first().click();
  await page.getByText(note, { exact: true }).first().waitFor();

  await page.getByTestId('nav-capture').filter({ visible: true }).first().click();
  await context.grantPermissions(['microphone'], { origin: base.origin });
  await page.locator('#open-voice-capture').click();
  await page.locator('#start-mic-btn').click();
  const active = page.getByTestId('recording-active');
  const declined = page.getByTestId('mic-declined-notice');
  await active.or(declined).waitFor();
  if (await declined.isVisible()) throw new Error(await declined.innerText());
  await page.waitForFunction(() => {
    const clock = document.getElementById('voice-timer-text')?.textContent;
    return clock && clock !== '00:00';
  }, null, { polling: 100 });
  await page.locator('#stop-mic-btn').click();
  await page.locator('#voice-caption-input').fill('A test recording from the trip.');
  await page.locator('#save-recorded-voice-btn').click();
  const recordedAudio = page.locator('#ws-source-rail audio');
  const readMediaHash = element => fetch(element.currentSrc || element.src)
    .then(response => response.arrayBuffer())
    .then(bytes => crypto.subtle.digest('SHA-256', bytes))
    .then(hash => Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join(''));
  await recordedAudio.waitFor();
  const recordedHash = await recordedAudio.evaluate(readMediaHash);
  await page.reload();
  await page.locator('[data-testid^="recent-row-src-user-voice-"]').first().click();
  assert.equal(await recordedAudio.evaluate(readMediaHash), recordedHash);
  await recordedAudio.evaluate(audio => audio.play());
  await page.waitForFunction(() => document.querySelector('#ws-source-rail audio')?.currentTime > 0.05);
  await page.getByTestId('rail-close-btn').click();

  const photo = await readFile(new URL('../assets/images/field-notes.webp', import.meta.url));
  const expectedHash = createHash('sha256').update(photo).digest('hex');
  await page.locator('#open-photo-capture').click();
  await page.locator('#photo-file-input').setInputFiles({ name: 'Field notes.webp', mimeType: 'image/webp', buffer: photo });
  await page.locator('.photo-preview-box img').waitFor();
  await page.locator('#save-photo-btn').click();
  await page.locator('#ws-source-rail .rail-photo-wrap img').waitFor();
  await page.reload();
  await page.locator('[data-testid^="recent-row-src-user-photo-"]').first().click();
  assert.equal(await page.locator('#ws-source-rail .rail-photo-wrap img').evaluate(readMediaHash), expectedHash);

  const otherTab = await context.newPage();
  watch(otherTab);
  const tabs = [page, otherTab];
  const titles = ['Packing list from the train', 'Packing list from the café'];
  await Promise.all(tabs.map(async (tab, i) => {
    await tab.goto(new URL('workspace/', base).href);
    await tab.getByTestId('capture-note-btn').click();
    await tab.locator('#note-title-input').fill(titles[i]);
    await tab.getByTestId('note-body-input').fill('Keep this original.');
  }));
  await Promise.all(tabs.map(async (tab, i) => {
    await tab.getByTestId('save-note-btn').click();
    await tab.getByTestId('rail-source-title').filter({ hasText: titles[i] }).waitFor();
  }));
  await page.goto(new URL('workspace/?view=memories', base).href);
  for (const title of titles) await page.getByText(title, { exact: true }).first().waitFor();
  await page.locator('#rail-options-menu summary').click();
  await page.locator('#reset-sample-btn').click();
  await page.getByTestId('toast').filter({ hasText: /sample (?:was )?reset|sample restored/i }).waitFor();
  await page.goto(new URL('workspace/?view=memories', base).href);
  for (const title of titles) await page.getByText(title, { exact: true }).first().waitFor();
  await page.locator('[data-testid^="feed-row-src-user-photo-"][data-open-source]').first().click();
  assert.equal(await page.locator('#ws-source-rail .rail-photo-wrap img').evaluate(readMediaHash), expectedHash);
  await page.getByTestId('nav-capture').filter({ visible: true }).first().click();
  await page.locator('#rail-options-menu summary').click();
  await page.locator('#rail-empty-toggle').click();
  await page.getByTestId('toast').filter({ hasText: /sample hidden/i }).waitFor();
  const newTitle = 'Personal notebook without the sample';
  await page.getByTestId('capture-note-btn').click();
  await page.locator('#note-title-input').fill(newTitle);
  await page.getByTestId('note-body-input').fill('Keep the sample hidden.');
  await page.getByTestId('save-note-btn').click();
  await page.getByTestId('rail-source-title').filter({ hasText: newTitle }).waitFor();
  await page.goto(new URL('workspace/?view=memories', base).href);
  await page.getByText(newTitle, { exact: true }).first().waitFor();
  const visibleSources = await page.locator('[data-testid^="feed-row-"]').evaluateAll(rows => rows.map(row => row.dataset.openSource));
  assert.equal(visibleSources.length, 6);
  assert.ok(visibleSources.every(id => id.startsWith('src-user-')), 'Blank workspace displayed example records');
  await context.close();

  const phone = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' });
  watch(phone);
  await phone.goto(base.href);
  await phone.getByTestId('film-play').waitFor();
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 320);
  await phone.locator('#nav-menu summary').tap();
  await phone.locator('.nav-menu-panel a[href="/for-judge/"]').waitFor();
  assert.deepEqual(failures, []);
  console.log('Verified Carmel clipping, memory answers, correction, judges page, deep-links, saved media, concurrent notes, sample reset and mobile layout.');
} finally {
  await browser.close();
}
