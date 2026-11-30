import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { enterJudge, judgeDestination, judgeTestUrl } from './judge-session.mjs';

const base = new URL(process.argv[2]);
const invite = judgeTestUrl(base);
const request = (path, options = {}) => fetch(new URL(path, base), { redirect: 'manual', ...options });
const getCookie = response => response.headers.get('set-cookie')?.split(';')[0];

const captureUrl = '/workspace/?view=capture';
const publicCapture = await request(captureUrl);
assert.equal(publicCapture.status, 200, 'The Capture preview opens without an invitation');
assert.match(await publicCapture.text(), /<title>Memoed — Workspace<\/title>/);
assert.equal(getCookie(publicCapture), undefined);
assert.equal((await request(captureUrl, { method: 'HEAD' })).status, 200);
assert.equal((await request('/workspace/workspace.js')).status, 200);

const publicSamples = [
  '/workspace/?preview=1&view=memories',
  '/workspace/?preview=1&view=memories&open=src-w-carmel-guide',
  '/workspace/?preview=1&view=preparation',
  '/workspace/?preview=1&view=preparation&open=src-cb-dawn',
  '/workspace/?preview=1&q=inn+parking&open=src-inn-voice',
];
for (const path of publicSamples) {
  const response = await request(path);
  assert.equal(response.status, 200, path);
  const html = await response.text();
  assert.match(html, /<title>Memoed — Workspace<\/title>/);
  assert.doesNotMatch(html, /data-judge-locked/);
}

const entries = await Promise.all([request(invite), request(invite)]);
for (const entry of entries) {
  assert.equal(entry.status, 303, 'A valid invitation should establish a session');
  assert.equal(entry.headers.get('location'), judgeDestination);
  assert.match(entry.headers.get('set-cookie'), /^__Host-memoed-judge=.*; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax$/);
  assert.equal(entry.headers.get('cache-control'), 'private, no-store');
  assert.equal(entry.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(await entry.text(), '');
}

const cookie = getCookie(entries[0]);
const admitted = await request(judgeDestination, { headers: { Cookie: cookie } });
assert.equal(admitted.status, 200);
assert.equal(admitted.headers.get('cache-control'), 'private, no-store');
assert.match(await admitted.text(), /Memoed — Workspace/);
assert.equal((await request('/demo/', { headers: { Cookie: cookie } })).headers.get('location'), judgeDestination);

for (const path of ['/workspace/', '/workspace', '/workspace.html', '/workspace/index.html', '/%77orkspace/',
  '/workspace/?view=memories', '/workspace/?view=preparation', '/workspace/?view=capture&view=memories',
  '/workspace/?preview=1&view=memories&open=src-judge-carmel-guide',
  '/workspace/?preview=1&view=memories&view=preparation', '/demo/']) {
  const response = await request(path);
  assert.equal(response.status, 303, path);
  assert.equal(response.headers.get('location'), '/for-judge/');
}
for (const path of ['/workspace/companion/local/', '/workspace/companion/cloud/', '/demo/originals/sample-carmel-dawn.txt',
  '/api/demo/status', '/api/judge/authority/control', '/workspace/downloads/memoed-chrome-judge.zip']) {
  assert.equal((await request(path)).status, 401, path);
}
assert.equal((await request('/api/demo/status', { headers: { Cookie: cookie } })).status, 404);
assert.equal((await request('/api/judge/authority/control', {
  method: 'POST', headers: { Cookie: cookie, Origin: 'https://other.example' },
})).status, 403);
assert.equal((await request(judgeDestination, { headers: { Cookie: cookie + 'a' } })).status, 303);
const expired = cookie.replace(/=\d+\./, '=1000000000.');
assert.equal((await request(judgeDestination, { headers: { Cookie: expired } })).status, 303);

const wrong = new URL(invite);
wrong.searchParams.set('code', 'invalid-judge-code');
const ambiguous = new URL(invite);
ambiguous.searchParams.append('code', 'ambiguous');
for (const response of [await request(wrong), await request(ambiguous), await request(invite, { method: 'HEAD' }),
  await request(invite, { headers: { 'Sec-Purpose': 'prefetch' } })]) {
  assert.equal(response.headers.get('location'), '/for-judge/');
  assert.equal(getCookie(response), undefined);
}
const notice = await request('/for-judge/');
assert.equal(notice.status, 200);
const publicJudgePage = await notice.text();
assert.match(publicJudgePage, /Devpost/);
assert.match(publicJudgePage, /Load the extension/);
assert.match(publicJudgePage, /\/releases\/download\/v0\.1\.0\/memoed-chrome-on-device\.zip/);
assert.match(publicJudgePage, /Developer mode/);
assert.match(publicJudgePage, /Load unpacked/);
assert.match(publicJudgePage, /Install the APK/);
assert.match(publicJudgePage, /memoed-android-arm64[.]apk/);
assert.match(publicJudgePage, /Build with Xcode/);
assert.match(publicJudgePage, /#ios-source-and-signing/);
assert.equal(notice.headers.get('referrer-policy'), 'no-referrer');

const browser = await chromium.launch({ channel: 'chrome' });
const ignoreHTTPSErrors = base.hostname === 'localhost';
try {
  const preview = await browser.newPage({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors });
  await preview.goto(base.href);
  await preview.getByText('Firebase AI Logic', { exact: true }).waitFor();
  const previewButton = preview.getByTestId('header-workspace-cta');
  assert.equal((await previewButton.innerText()).trim(), 'Preview');
  const colors = await preview.locator('.header-actions > a.header-btn').evaluateAll(links => links.map(link => getComputedStyle(link).backgroundColor));
  assert.equal(colors.length, 2);
  assert.ok(colors.every(color => color !== 'rgba(0, 0, 0, 0)'));
  assert.notEqual(colors[0], colors[1]);
  await previewButton.click();
  assert.equal(preview.url(), new URL(captureUrl, base).href);
  await preview.getByTestId('capture-note-btn').click();
  await preview.locator('#note-title-input').fill('Public preview note');
  await preview.getByTestId('note-body-input').fill('This preview note should survive a reload.');
  await preview.getByTestId('save-note-btn').click();
  await preview.getByTestId('rail-source-title').filter({ hasText: 'Public preview note' }).waitFor();
  await preview.reload();
  await preview.getByTestId('nav-memories').click();
  await preview.getByText('Public preview note', { exact: true }).first().waitFor();
  assert.equal(await preview.getByRole('heading', { name: 'Install in Chrome' }).isVisible(), false);
  await preview.goto(new URL(publicSamples[1], base).href);
  await preview.getByTestId('rail-source-title').filter({ hasText: 'Carmel Beach Guide' }).waitFor();
  await preview.close();

  for (const width of [320, 390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, ignoreHTTPSErrors });
    await page.goto(base.href);
    if (width >= 960) {
      const button = page.locator('header').getByTestId('nav-for-judges');
      await button.waitFor();
      for (const link of [page.getByTestId('header-workspace-cta'), button]) {
        const bounds = await link.boundingBox();
        assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width);
      }
      await button.focus();
      await Promise.all([page.waitForURL('**/for-judge/'), page.keyboard.press('Enter')]);
    } else {
      await page.locator('#nav-menu summary').click();
      await Promise.all([page.waitForURL('**/for-judge/'), page.locator('.nav-menu-panel a[href="/for-judge/"]').click()]);
    }
    assert.equal(new URL(page.url()).pathname, '/for-judge/');
    await page.getByRole('heading', { name: /Everything you need/ }).waitFor();
    await page.getByRole('heading', { name: 'Load the extension' }).waitFor();
    assert.equal(await page.getByRole('link', { name: 'Download ZIP' }).isVisible(), true);
    assert.equal(await page.getByRole('link', { name: 'Download APK' }).isVisible(), true);
    assert.equal(await page.getByRole('link', { name: /iOS build & signing guide/ }).isVisible(), true);
    await page.waitForLoadState('load');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    await enterJudge(page.context(), base);
    await page.goto(new URL(judgeDestination, base).href);
    assert.equal(page.url(), new URL(judgeDestination, base).href);
    await page.getByRole('heading', { name: 'Install in Chrome', exact: true }).waitFor();
    assert.equal(await page.getByTestId('nav-capture').isVisible(), false);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log('Judge access and three Chrome viewport checks passed.');
