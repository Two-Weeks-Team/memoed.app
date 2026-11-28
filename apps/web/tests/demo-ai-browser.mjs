import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const [origin, profile, report] = process.argv.slice(2);
assert.ok(origin && profile, 'Provide the demo origin and a disposable Chrome profile with the model cache.');
const base = new URL(origin);
const sourceId = 'sample-carmel-dawn';
const context = await chromium.launchPersistentContext(profile, {
  channel: 'chrome',
  headless: false, locale: 'en-US', ignoreDefaultArgs: true,
  args: ['--remote-debugging-pipe', '--user-data-dir=' + resolve(profile), '--no-default-browser-check',
    '--no-first-run', '--start-minimized', 'about:blank'],
});
try {
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const outside = [];
  page.on('pageerror', (error) => errors.push(error.name));
  await context.route(/^https?:/, (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base.origin) return route.continue();
    outside.push(url.origin);
    return route.abort();
  });
  await page.addInitScript(() => {
    const prototype = globalThis.LanguageModel?.prototype;
    globalThis.demoNativePrompts = 0;
    if (prototype?.prompt) {
      const prompt = prototype.prompt;
      prototype.prompt = function (...args) {
        globalThis.demoNativePrompts++;
        return Reflect.apply(prompt, this, args);
      };
    }
  });
  assert.equal((await page.goto(new URL('/demo/', base).href)).status(), 200);
  const contextModel = await page.evaluate(async () => ({
    chrome: navigator.userAgentData?.brands.find((brand) => brand.brand === 'Google Chrome')?.version,
    availability: await Promise.race([
      globalThis.LanguageModel?.availability({
        expectedInputs: [{ type: 'text', languages: ['en'] }],
        expectedOutputs: [{ type: 'text', languages: ['en'] }],
      }),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 12_000)),
    ]),
  }));
  assert.ok(Number(contextModel.chrome) >= 157);
  assert.ok(['available', 'downloadable', 'downloading', 'pending'].includes(contextModel.availability));
  const prepare = page.locator('#prepare-device');
  await prepare.click();
  await page.waitForFunction(() => ['available', 'failed', 'unavailable'].includes(
    document.querySelector('#device-model-state').dataset.state), undefined, { timeout: 180_000 });
  assert.equal(await page.locator('#device-model-state').getAttribute('data-state'), 'available',
    await page.locator('#device-model-state').innerText());
  assert.equal(await page.evaluate(() => globalThis.demoNativePrompts), 0);

  await page.getByRole('button', { name: 'Start demo', exact: true }).click();
  const active = page.locator('#active');
  const timer = page.locator('#remaining');
  await active.getByRole('button', { name: 'Dawn at Carmel', exact: true }).click();
  const hardEndsAt = await timer.getAttribute('data-hard-ends-at');
  const card = page.locator('.source-card[data-source-id="' + sourceId + '"]');
  await card.getByRole('button', { name: 'Open original', exact: true }).click();
  const original = page.locator('.original[data-source-id="' + sourceId + '"]');
  const originalBefore = await original.locator('.original-text').innerText();
  const link = await original.getByRole('link', { name: 'Open saved file' }).getAttribute('href');
  const question = 'Where did my note suggest going after finding photographers at the north end?';
  await original.getByLabel('Ask about this original (English)').fill(question);
  await original.getByRole('button', { name: 'Ask on this device', exact: true }).click();
  const answer = original.locator('.device-answer');
  await answer.waitFor({ state: 'visible', timeout: 38_000 });
  const answerText = await answer.locator('p').allTextContents();
  assert.match(answerText.join(' '), /south end/i);
  assert.equal(await page.evaluate(() => globalThis.demoNativePrompts), 1);
  if (report) await page.screenshot({ path: report.replace(/\.json$/, '-answer.png'), fullPage: true });
  await answer.getByRole('button', { name: 'View answer’s original' }).click();
  assert.equal(await original.locator('.original-text').innerText(), originalBefore);
  assert.equal(await timer.getAttribute('data-hard-ends-at'), hardEndsAt);
  const file = await context.request.get(new URL(link, base).href);
  assert.ok(file.ok());
  assert.equal((await file.text()).trim(), originalBefore.trim());
  const originalSha256 = createHash('sha256').update(await file.body()).digest('hex');

  await page.getByRole('button', { name: 'End demo', exact: true }).click();
  await page.locator('#availability').getByText('Available', { exact: true }).waitFor();
  await page.waitForFunction(async () => (await indexedDB.databases())
    .every(({ name }) => !name?.startsWith('memoed-demo-ai-v1:')));
  assert.equal(await answer.count(), 0);
  assert.equal(await page.evaluate(() => globalThis.demoNativePrompts), 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(outside, []);
  const summary = {
    origin: base.origin, observedAt: new Date().toISOString(), browser: context.browser().version(),
    modelAvailabilityBeforePreparation: contextModel.availability, modelAvailability: 'available',
    firebaseApp: '13.3.0', firebaseAi: '3.1.0',
    modelPreparationBeforeAdmission: true, firebaseOnlyOnDevice: true, nativePromptCalls: 1,
    question, answer: answerText, sourceId, originalSha256, reopenedOriginal: true,
    hardDeadlineUnchanged: true, demoJournalPurged: true, outsideHttpOrigins: outside,
  };
  if (report) await writeFile(report, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
} finally {
  await context.close();
}
