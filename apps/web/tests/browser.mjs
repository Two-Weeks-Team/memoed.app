import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { enterJudge } from './judge-session.mjs';

const base = new URL(process.argv[2] || 'http://127.0.0.1:8787/');
const browser = await chromium.launch({
  channel: 'chromium',
  executablePath: process.env.CHROME_PATH || undefined,
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--use-file-for-fake-audio-capture=' + fileURLToPath(new URL('../assets/audio/gangmun-voice.wav', import.meta.url)),
  ],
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
  await page.waitForFunction(() => Number(document.querySelector('#vm-wave-track')?.getAttribute('aria-valuenow')) > 0.1);
  const spokenCue = page.waitForFunction(() => {
    const audio = document.querySelector('#vm-audio');
    const word = document.querySelector('#vm-transcript .is-speaking');
    return audio && !audio.paused && !audio.muted && audio.currentTime > 2.4 && word?.textContent === 'notebook';
  }, null, { polling: 30 });
  await page.getByTestId('hero-play-voice').click();
  await spokenCue;
  await page.waitForFunction(() => document.querySelector('#vm-audio').ended && document.querySelector('#vm-prep-dock').dataset.landed === 'true');

  const paragraph = page.locator('p.article-p[data-para="¶3"]');
  await paragraph.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => !document.querySelector('#capture').classList.contains('is-waiting'));
  await page.locator('#capture').evaluate(section => Promise.all(section.getAnimations().map(animation => animation.finished)));
  const selection = await paragraph.evaluate(element => {
    const text = element.firstChild;
    const start = text.textContent.indexOf('By 6:25');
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
  assert.ok(selected.startsWith('By 6:25') && selected.length <= 28);
  await page.locator('#clip-save-btn').click();
  const savedExcerpt = await page.locator('#clip-list blockquote').first().textContent();
  assert.equal(savedExcerpt.replace(/^[“"]|[”"]$/g, '').trim(), selected);

  await page.locator('[data-q="visited"]').click();
  await page.locator('[data-inspect-evidence="sokcho"]').click();
  assert.match(await page.locator('#mem-evidence-drawer').innerText(), /friend|shared/i);
  await page.locator('[data-choice="recheck"]').click();
  assert.match(await page.locator('#prep-live-decision').innerText(), /on site/i);
  for (const quote of ['#prep-src-voice blockquote', '#prep-src-article blockquote']) {
    assert.ok((await page.locator(quote).textContent()).trim());
  }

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
  await page.locator('#desktop-options-menu summary').click();
  await page.locator('#reset-sample-btn').click();
  await page.getByTestId('toast').filter({ hasText: /sample (?:was )?reset|sample restored/i }).waitFor();
  await page.goto(new URL('workspace/?view=memories', base).href);
  for (const title of titles) await page.getByText(title, { exact: true }).first().waitFor();
  await page.locator('[data-testid^="feed-row-src-user-photo-"][data-open-source]').first().click();
  assert.equal(await page.locator('#ws-source-rail .rail-photo-wrap img').evaluate(readMediaHash), expectedHash);
  await page.getByTestId('nav-capture').filter({ visible: true }).first().click();
  await page.locator('#desktop-options-menu summary').click();
  await page.locator('#desktop-empty-toggle').click();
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
  await enterJudge(phone.context(), base);
  watch(phone);
  await phone.goto(base.href);
  await phone.locator('#vm-transcript span').first().waitFor();
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth), 320);
  assert.ok(await phone.locator('#vm-prep-dock').evaluate(element => element.getBoundingClientRect().bottom <= innerHeight));
  await phone.getByTestId('hero-play-voice').tap();
  await phone.waitForFunction(() => !document.querySelector('#vm-audio').paused && document.querySelector('#vm-audio').currentTime > 0.1);
  await phone.waitForFunction(() => document.querySelector('#vm-audio').ended);
  assert.deepEqual(failures, []);
  console.log('Verified playback, motion, clipping, preparation, saved media, concurrent notes, sample reset and mobile playback.');
} finally {
  await browser.close();
}
