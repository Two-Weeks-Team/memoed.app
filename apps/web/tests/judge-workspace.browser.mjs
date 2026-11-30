import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { enterJudge, judgeDestination } from './judge-session.mjs';

const base = new URL(process.argv[2]);
const expectedDigest = process.env.MEMOED_JUDGE_PACKAGE_SHA256;
assert.match(expectedDigest ?? '', /^[a-f0-9]{64}$/);
const dir = await mkdtemp(join(tmpdir(), 'memoed-judge-browser-'));
let context;
try {
  context = await chromium.launchPersistentContext(join(dir, 'profile'), {
    channel: 'chrome', ignoreHTTPSErrors: true, locale: 'en-US',
    acceptDownloads: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--disable-background-networking', '--no-proxy-server'],
  });
  await context.addInitScript(() => {
    Object.defineProperty(globalThis, 'LanguageModel', { configurable: true, value: { availability: async () => 'available' } });
  });
  await enterJudge(context, base);
  const page = context.pages()[0];
  context.setDefaultTimeout(7000);
  await page.goto(new URL(judgeDestination, base).href);
  const setup = page.getByRole('heading', { name: 'Install in Chrome' });
  await setup.waitFor();
  assert.match(await page.locator('#judge-preview-excerpt').innerText(), /white-sand cove.+morning walks/);
  assert.equal(await page.getByTestId('nav-capture').isVisible(), false);
  const [download] = await Promise.all([
    page.waitForEvent('download'), page.getByRole('link', { name: 'Download Memoed for Chrome' }).click(),
  ]);
  const downloaded = await download.path();
  assert.equal(createHash('sha256').update(await readFile(downloaded)).digest('hex'), expectedDigest);
  const recheck = () => Promise.all([
    page.waitForEvent('domcontentloaded'), page.getByRole('button', { name: 'Check installation' }).click(),
  ]);
  await recheck();
  assert.equal(await setup.isVisible(), true, 'downloading does not install the extension');

  const extension = join(dir, 'extension');
  execFileSync('unzip', ['-q', downloaded, '-d', extension]);
  const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.1');
  assert.equal(manifest.minimum_chrome_version, '157');
  assert.deepEqual(manifest.externally_connectable.matches, [
    'https://' + base.hostname + '/workspace/*',
  ]);
  const panelBundle = await readFile(join(extension, 'sidepanel.js'), 'utf8');
  for (const mode of ['local', 'cloud']) assert.ok(panelBundle.includes(new URL('/workspace/companion/' + mode + '/', base).href));
  const browserCdp = await context.browser().newBrowserCDPSession();
  const { id } = await browserCdp.send('Extensions.loadUnpacked', { path: extension });
  assert.equal(id, 'oapmbcnpgnghjcnlpmhjigfjfnhmdlgp');
  await recheck();
  await page.waitForFunction(() => Boolean(window.chrome?.runtime?.sendMessage));
  const installed = await page.evaluate(async () => (await import('/workspace/chrome-setup.js')).checkJudgeExtension());
  assert.equal(installed, true, await page.locator('#judge-setup-status').innerText());
  await page.getByTestId('rail-source-title').filter({ hasText: 'Carmel Beach Guide' }).waitFor();
  assert.equal(await setup.isVisible(), false);
  assert.match(await page.getByTestId('rail-article-context').innerText(), /white-sand cove.+morning walks/);
  const local = await context.request.get(new URL('/workspace/companion/local/', base).href);
  assert.equal(local.status(), 200);
  assert.match(await local.text(), /connect-src 'none'/);

  const outside = await context.newPage();
  await outside.goto(new URL('/samples/carmel-guide', base).href);
  assert.equal(await outside.evaluate(() => Boolean(globalThis.chrome?.runtime?.sendMessage)), false);
  await outside.close();

  await page.getByTestId('nav-capture').filter({ visible: true }).first().click();
  await page.getByRole('button', { name: 'Save reading', exact: true }).click();
  await page.getByLabel('Verbatim passage').fill('The guide recommends morning walks.');
  await page.getByLabel('Title (optional)').fill('Judge rehearsal reading');
  await page.getByLabel('Source URL (optional)').fill(new URL('/samples/carmel-guide', base).href);
  await page.getByRole('button', { name: 'Save reading locally' }).click();
  await page.getByRole('heading', { name: 'Ask about this reading' }).waitFor();
  await page.getByRole('textbox', { name: 'Question' }).fill('What does the guide recommend?');
  const cloud = page.getByRole('button', { name: 'Try hybrid with cloud consent' });
  if (await cloud.isVisible()) {
    const requests = [];
    const record = request => {
      if (new URL(request.url()).origin !== base.origin || request.url().includes('/api/judge/authority/')) requests.push(request.url());
    };
    context.on('request', record);
    try {
      const [cloudTab] = await Promise.all([page.waitForEvent('popup'), cloud.click()]);
      assert.equal(new URL(cloudTab.url()).pathname, '/workspace/companion/cloud/');
      await cloudTab.locator('#question').filter({ hasText: 'What does the guide recommend?' }).waitFor();
      assert.match(await cloudTab.locator('#reference').innerText(), /morning walks/);
      assert.equal(await cloudTab.locator('#consent').isChecked(), false);
      assert.equal(await cloudTab.locator('#send').isEnabled(), false);
      await cloudTab.locator('#cancel').click();
      await cloudTab.close();
      assert.deepEqual(requests, []);
    } finally {
      context.off('request', record);
    }
  }
  const [popup] = await Promise.all([
    page.waitForEvent('popup'), page.getByRole('button', { name: 'On-device only' }).click(),
  ]);
  assert.equal(new URL(popup.url()).pathname, '/workspace/companion/local/');
  await popup.close();
  await browserCdp.send('Extensions.uninstall', { id });
  await page.bringToFront();
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await setup.waitFor();
  assert.equal(await page.getByTestId('nav-capture').isVisible(), false);
} finally {
  await context?.close();
  await rm(dir, { recursive: true, force: true });
}
console.log('The downloaded judge release unlocks the workspace only while installed in this Chrome profile.');
