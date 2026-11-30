import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { judgeDestination, judgeTestUrl } from './judge-session.mjs';

const base = new URL(process.argv[2]);
const invite = judgeTestUrl(base);
const request = (path, options = {}) => fetch(new URL(path, base), { redirect: 'manual', ...options });
const getCookie = response => response.headers.get('set-cookie')?.split(';')[0];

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

for (const path of ['/workspace/', '/workspace', '/workspace.html', '/workspace/index.html', '/%77orkspace/', '/demo/']) {
  const response = await request(path);
  assert.equal(response.status, 303, path);
  assert.equal(response.headers.get('location'), '/for-judge/');
}
for (const path of ['/workspace/workspace.js', '/%77orkspace/workspace.js', '/demo/originals/sample-carmel-dawn.txt',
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
assert.match(await notice.text(), /Devpost/);
assert.equal(notice.headers.get('referrer-policy'), 'no-referrer');

const browser = await chromium.launch({ channel: 'chrome' });
try {
  for (const width of [320, 390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.goto(base.href);
    const button = page.locator('header').getByRole('link', { name: 'For judge', exact: true });
    await button.waitFor();
    const bounds = await button.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
    await button.focus();
    await Promise.all([page.waitForURL('**/for-judge/'), page.keyboard.press('Enter')]);
    assert.equal(new URL(page.url()).pathname, '/for-judge/');
    await page.getByRole('heading', { name: 'For judge' }).waitFor();
    await page.goto(invite.href);
    assert.equal(page.url(), new URL(judgeDestination, base).href);
    await page.getByRole('heading', { name: 'Install in Chrome', exact: true }).waitFor();
    assert.equal(await page.getByTestId('nav-capture').isVisible(), false);
    await page.close();
  }
} finally {
  await browser.close();
}
console.log('Judge access and three Chrome viewport checks passed.');
