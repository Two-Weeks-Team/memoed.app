import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { enterJudge, judgeDestination } from './judge-session.mjs';

const base = new URL(process.argv[2]);
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await context.addInitScript(() => {
    Object.defineProperty(globalThis, 'LanguageModel', { configurable: true, value: { availability: async () => 'available' } });
  });
  await enterJudge(context, base);
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(new URL(judgeDestination, base).href);
  await page.getByTestId('rail-source-title').filter({ hasText: 'Carmel Beach Guide' }).waitFor();
  assert.match(await page.getByTestId('rail-article-context').innerText(), /white-sand cove.+morning walks/);
  assert.equal(await page.getByRole('link', { name: 'Open Carmel Beach Guide' }).getAttribute('href'), '/samples/carmel-guide');
  const local = await context.request.get(new URL('/workspace/companion/local/', base).href);
  assert.equal(local.status(), 200);
  assert.match(await local.text(), /connect-src 'none'/);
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
      if (new URL(request.url()).origin !== base.origin || request.url().includes('/api/judge/authority/')) {
        requests.push(request.url());
      }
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
} finally {
  await browser.close();
}
console.log('Judge workspace opens the existing source rail and serves the no-cloud companion.');
