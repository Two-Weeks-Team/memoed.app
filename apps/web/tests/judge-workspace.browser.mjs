import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { enterJudge, judgeDestination } from './judge-session.mjs';

const base = new URL(process.argv[2]);
const useRealModel = process.env.MEMOED_JUDGE_TEST_REAL_MODEL === '1';
const expectedDigest = process.env.MEMOED_JUDGE_PACKAGE_SHA256;
assert.match(expectedDigest ?? '', /^[a-f0-9]{64}$/);
const dir = await mkdtemp(join(tmpdir(), 'memoed-judge-browser-'));
let context;
try {
  const options = {
    channel: 'chrome', headless: !useRealModel, ignoreHTTPSErrors: true, locale: 'en-US',
    acceptDownloads: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging', '--no-proxy-server', ...(!useRealModel ? ['--disable-background-networking'] : [])],
  };
  const profile = join(dir, 'profile');
  context = await chromium.launchPersistentContext(profile, options);
  if (useRealModel && process.env.MEMOED_JUDGE_TEST_GEMMA4 === '1') {
    const settings = context.pages()[0];
    await settings.goto('chrome://flags/#gemma4-for-built-in-ai');
    const gemma = settings.getByRole('combobox', { name: 'Gemma 4 for Built-in AI' });
    await gemma.selectOption({ label: 'Enabled' });
    assert.equal(await gemma.evaluate(select => select.selectedOptions[0].textContent.trim()), 'Enabled');
    await context.close();
    context = await chromium.launchPersistentContext(profile, options);
    await context.pages()[0].goto('chrome://flags/#gemma4-for-built-in-ai');
    const enabled = await context.pages()[0].getByRole('combobox', { name: 'Gemma 4 for Built-in AI' })
      .evaluate(select => select.selectedOptions[0].textContent.trim());
    assert.equal(enabled, 'Enabled');
    console.log(JSON.stringify({ gemma4BrowserFlag: enabled }));
  }
  if (!useRealModel) await context.addInitScript(() => {
    Object.defineProperty(globalThis, 'LanguageModel', { configurable: true, value: { availability: async () => 'available' } });
  });
  await enterJudge(context, base);
  let page = context.pages()[0];
  context.setDefaultTimeout(7000);
  await page.goto(new URL(judgeDestination, base).href);
  const setup = page.getByRole('heading', { name: 'Install in Chrome' });
  await setup.waitFor();
  await page.getByRole('heading', { name: 'Memories', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Original source', exact: true }).waitFor();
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
  assert.equal(await page.getByRole('heading', { name: 'Ask about this reading' }).isVisible(), false);
  const panel = await context.newPage();
  await panel.goto('chrome-extension://' + id + '/sidepanel.html');
  const tabSession = await context.newCDPSession(outside);
  const { targetInfo } = await tabSession.send('Target.getTargetInfo');
  const { targetInfos } = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const sourceTab = targetInfos.find(tab => tab.targetId === targetInfo.parentId || tab.url === outside.url());
  assert.ok(sourceTab, 'the original has a real Chrome tab');
  await outside.bringToFront();
  await browserCdp.send('Extensions.triggerAction', { id, targetId: sourceTab.targetId });
  const quote = await outside.locator('main p').first().evaluate(paragraph => {
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    return range.toString();
  });
  await panel.getByRole('button', { name: 'Save selection' }).click();
  const card = panel.locator('#readings li').filter({ hasText: quote });
  await card.waitFor();
  const [stored] = (await panel.evaluate(() => chrome.runtime.sendMessage({ type: 'list' }))).readings;
  const openWorkspace = () => Promise.all([
    context.waitForEvent('page'), card.getByRole('button', { name: 'Open in workspace' }).click(),
  ]).then(([tab]) => tab);
  async function assertOriginal(tab) {
    await tab.getByRole('heading', { name: 'Ask about this reading' }).waitFor();
    assert.equal(new URL(tab.url()).hash, '');
    assert.equal(new URL(tab.url()).searchParams.get('open'), 'src-chrome-' + stored.id);
    assert.equal(await tab.getByTestId('rail-article-context').locator('.article-context-p.is-highlighted').innerText(), quote);
    assert.equal(await tab.getByRole('link', { name: 'Open original', exact: true }).getAttribute('href'), outside.url());
    const state = await tab.evaluate(() => JSON.parse(localStorage.getItem('memoed.web.workspace.v1')));
    const reading = state.userSources.filter(source => source.id === new URL(tab.url()).searchParams.get('open'));
    assert.equal(reading.length, 1);
    assert.equal(reading[0].originalSha256, stored.originalSha256);
    assert.deepEqual(reading[0].quoteAnchor, { before: stored.before, after: stored.after });
    assert.equal(reading[0].url, stored.url);
  }
  page = await openWorkspace();
  await assertOriginal(page);
  const again = await openWorkspace();
  await assertOriginal(again);
  await again.close();
  await page.reload();
  await assertOriginal(page);
  const preview = await context.newPage();
  await preview.goto(new URL('/workspace/?view=capture', base).href);
  await preview.getByTestId('nav-memories').click();
  await preview.locator('[data-open-source="src-chrome-' + stored.id + '"]').click();
  await preview.getByRole('link', { name: 'Open original', exact: true }).waitFor();
  assert.equal(await preview.getByRole('heading', { name: 'Ask about this reading' }).isVisible(), false);
  await preview.close();
  const sourceUrl = outside.url();
  await outside.close();
  const [original] = await Promise.all([
    context.waitForEvent('page'), page.getByRole('link', { name: 'Open original', exact: true }).click(),
  ]);
  await original.waitForURL(sourceUrl);
  const originalSession = await context.newCDPSession(original);
  const { targetInfo: originalTarget } = await originalSession.send('Target.getTargetInfo');
  const { targetInfos: originalTabs } = await browserCdp.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const originalTab = originalTabs.find(tab => tab.targetId === originalTarget.parentId || tab.url === sourceUrl);
  assert.ok(originalTab, 'the reopened original has its own Chrome tab');
  await original.bringToFront();
  await browserCdp.send('Extensions.triggerAction', { id, targetId: originalTab.targetId });
  await card.getByRole('button', { name: 'Locate passage' }).click();
  await original.waitForFunction(() => CSS.highlights.has('memoed-original'));
  assert.equal(await original.evaluate(() => [...CSS.highlights.get('memoed-original')][0].toString()), quote);
  await original.close();
  await page.getByRole('textbox', { name: 'Question' }).fill('What does the guide recommend?');
  const cloud = page.getByRole('button', { name: 'Try hybrid with cloud consent' });
  if (await cloud.isVisible()) {
    // Delay only the response from the genuinely installed extension. Stop must
    // invalidate a pending start before any Companion tab is opened.
    await page.evaluate(() => {
      const runtime = chrome.runtime;
      const original = runtime.sendMessage;
      runtime.sendMessage = (id, message, callback) => original.call(runtime, id, message, reply => {
        if (message.type !== 'memoed.judge.status.v1') { callback(reply); return; }
        globalThis.releaseJudgeStatus = () => {
          runtime.sendMessage = original;
          callback(reply);
        };
      });
    });
    await cloud.click();
    await page.waitForFunction(() => typeof globalThis.releaseJudgeStatus === 'function');
    await page.getByRole('button', { name: 'Stop question' }).click();
    const unexpectedTab = page.waitForEvent('popup', { timeout: 600 }).then(() => true, () => false);
    await page.evaluate(() => globalThis.releaseJudgeStatus());
    assert.equal(await unexpectedTab, false);
    await page.getByText('Question stopped.', { exact: true }).waitFor();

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
  const ready = () => page.evaluate(async () => {
    const { readChromeSetup } = await import('/workspace/chrome-setup.js');
    return readChromeSetup();
  });
  let readiness = await ready();
  if (useRealModel) {
    console.log(JSON.stringify({ chrome: context.browser().version(), initial: readiness }));
    if (['downloadable', 'downloading'].includes(readiness.model)) {
      const preparation = await context.newPage();
      await preparation.goto(new URL('/workspace/companion/local/', base).href);
      await preparation.locator('#prepare-device').click();
      await preparation.waitForFunction(() => {
        const state = document.querySelector('#device-model-state')?.dataset.state;
        return state && state !== 'preparing';
      }, null, { timeout: 45_000 }).catch(() => {});
      const state = await preparation.locator('#device-model-state').getAttribute('data-state');
      console.log(JSON.stringify({ preparation: state }));
      await preparation.close();
      await page.bringToFront();
      await page.evaluate(() => dispatchEvent(new Event('focus')));
      readiness = await ready();
    }
  }
  if (readiness.model === 'available') {
    const external = [];
    const record = request => {
      const url = new URL(request.url());
      if (url.origin !== base.origin || url.pathname.startsWith('/api/')) external.push(url.origin + url.pathname);
    };
    context.on('request', record);
    const [popup] = await Promise.all([
      page.waitForEvent('popup'), page.getByRole('button', { name: 'On-device only' }).click(),
    ]);
    assert.equal(new URL(popup.url()).pathname, '/workspace/companion/local/');
    if (useRealModel) {
      await popup.locator('#continue').click();
      await page.getByText('Answered on this device', { exact: true }).waitFor({ timeout: 90_000 });
      assert.deepEqual(external, []);
      console.log(JSON.stringify({ onDeviceAnswer: true, externalQuestionRequests: external.length }));
    }
    context.off('request', record);
    await popup.close();
  } else {
    assert.equal(await page.getByRole('button', { name: 'On-device only' }).isEnabled(), false);
    console.log(JSON.stringify({ actualOnDeviceAnswer: false, readiness }));
  }
  await browserCdp.send('Extensions.uninstall', { id });
  await page.bringToFront();
  await page.evaluate(() => dispatchEvent(new Event('focus')));
  await page.getByRole('heading', { name: 'Install in Chrome' }).waitFor();
  assert.equal(await page.getByTestId('nav-capture').isVisible(), false);
} finally {
  await context?.close();
  await rm(dir, { recursive: true, force: true });
}
console.log('The installed judge release hands off a single real Chrome reading and reopens its exact passage.');
