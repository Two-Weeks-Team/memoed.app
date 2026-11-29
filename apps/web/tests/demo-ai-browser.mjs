import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const [origin, profile, report] = process.argv.slice(2);
assert.ok(origin && profile, 'Provide the demo origin and a disposable Chrome profile, or use --correction-only.');
const correctionOnly = profile === '--correction-only';
const base = new URL(origin);
const sourceId = 'sample-carmel-dawn';
const lock = JSON.parse(await readFile(new URL('../../companion/package-lock.json', import.meta.url), 'utf8'));
const buildDeclared = {
  firebaseApp: lock.packages['node_modules/firebase'].version,
  firebaseAi: lock.packages['node_modules/@firebase/ai'].version,
  inferenceMode: 'ONLY_ON_DEVICE',
};
const browser = correctionOnly ? await chromium.launch({ channel: 'chrome', headless: true }) : null;
const context = browser ? await browser.newContext({ locale: 'en-US' }) : await chromium.launchPersistentContext(profile, {
  channel: 'chrome',
  headless: false, locale: 'en-US', ignoreDefaultArgs: true,
  args: ['--remote-debugging-pipe', '--user-data-dir=' + resolve(profile), '--no-default-browser-check',
    '--no-first-run', 'about:blank'],
});
const page = await context.newPage();
const end = page.getByRole('button', { name: 'End demo', exact: true });
try {
  page.setDefaultTimeout(15_000);
  const errors = [];
  const outside = [];
  let sdkResponse;
  page.on('pageerror', (error) => errors.push(error.name));
  page.on('response', (response) => {
    if (response.url() === new URL('/demo/device-ai.js', base).href) sdkResponse = response;
  });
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
  await page.waitForFunction(() => !document.querySelector('#prepare-device').disabled,
    undefined, { polling: 200 });
  assert.ok(sdkResponse?.ok());
  const sdkBundleSha256 = createHash('sha256').update(await sdkResponse.body()).digest('hex');
  const revision = await context.request.get(new URL('/revision.txt', base).href);
  const sourceCommit = revision.ok() ? (await revision.text()).trim() : null;
  if (sourceCommit !== null) assert.match(sourceCommit, /^[0-9a-f]{40}$/);
  const contextModel = correctionOnly ? null : await page.evaluate(async () => ({
    chrome: navigator.userAgentData?.brands.find((brand) => brand.brand === 'Google Chrome')?.version,
    availability: await Promise.race([
      globalThis.LanguageModel?.availability({
        expectedInputs: [{ type: 'text', languages: ['en'] }],
        expectedOutputs: [{ type: 'text', languages: ['en'] }],
      }),
      new Promise((resolve) => setTimeout(() => resolve('pending'), 12_000)),
    ]),
  }));
  if (contextModel) {
    assert.ok(Number(contextModel.chrome) >= 157);
    assert.ok(['available', 'downloadable', 'downloading', 'pending'].includes(contextModel.availability));
    await page.locator('.model-preparation > summary').click();
    await page.locator('#prepare-device').click();
    await page.waitForFunction(() => ['available', 'failed', 'unavailable'].includes(
      document.querySelector('#device-model-state').dataset.state),
    undefined, { timeout: 180_000, polling: 300 });
    assert.equal(await page.locator('#device-model-state').getAttribute('data-state'), 'available',
      await page.locator('#device-model-state').innerText());
  }
  assert.equal(await page.evaluate(() => globalThis.demoNativePrompts), 0);

  await page.getByRole('button', { name: 'Start demo', exact: true }).click();
  const active = page.locator('#active');
  const timer = page.locator('#remaining');
  await active.getByRole('button', { name: 'Dawn at Carmel', exact: true }).click();
  const hardEndsAt = await timer.getAttribute('data-hard-ends-at');
  assert.match(hardEndsAt, /^\d+$/);
  const card = page.locator('.source-card[data-source-id="' + sourceId + '"]');
  const openOriginal = card.getByRole('button', { name: 'Open original', exact: true });
  const search = active.getByLabel('Search the collection');
  const queryBeforeOpen = correctionOnly ? await search.inputValue() : null;
  if (correctionOnly) {
    await openOriginal.press('Enter');
  } else {
    await openOriginal.click();
  }
  const original = page.locator('.original[data-source-id="' + sourceId + '"]');
  const originalBefore = await original.locator('.original-text').innerText();
  const savedFile = original.getByRole('link', { name: 'Open saved file' });
  const link = await savedFile.getAttribute('href');
  if (correctionOnly) {
    const isFocused = (locator) => locator.evaluate((element) => document.activeElement === element);
    assert.ok(await isFocused(original.getByRole('heading', { name: 'Dawn at Carmel', exact: true })),
      'Opening an original from the keyboard should focus its heading');
    await page.keyboard.press('Tab');
    assert.ok(await isFocused(savedFile), 'The next Tab should stay in the original');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert.ok(await isFocused(original.getByRole('button', { name: 'Back to search' })));
    await page.keyboard.press('Enter');
    assert.ok(await isFocused(search));
    assert.equal(await search.inputValue(), queryBeforeOpen);
  }
  const question = 'Where did my note suggest going after finding photographers at the north end?';
  const questionField = original.getByLabel('Ask about this original (English)');
  await questionField.waitFor();
  const answer = original.locator('.device-answer');
  let answerText;
  if (!correctionOnly) {
    await questionField.fill(question);
    await original.getByRole('button', { name: 'Ask on this device', exact: true }).click();
    await answer.waitFor({ state: 'visible', timeout: 38_000 });
    answerText = await answer.locator('p').allTextContents();
    assert.match(answerText.join(' '), /south end/i);
    if (report) await page.screenshot({ path: report.replace(/\.json$/, '-answer.png'), fullPage: true });
    await answer.getByRole('button', { name: 'View answer’s original' }).click();
    assert.equal(await original.locator('.original-text').innerText(), originalBefore);
  }
  assert.equal(await timer.getAttribute('data-hard-ends-at'), hardEndsAt);
  const file = await context.request.get(new URL(link, base).href);
  assert.ok(file.ok());
  assert.equal((await file.text()).trim(), originalBefore.trim());
  const originalSha256 = createHash('sha256').update(await file.body()).digest('hex');

  const parking = page.locator('[data-preparation-source="sample-carmel-parking"]');
  const parkingBefore = await parking.innerText();
  const dawn = page.locator('[data-preparation-source="sample-carmel-dawn"]');
  const correction = 'Try the south end after the point, past the tide pools.';
  await original.getByRole('button', { name: 'Correct', exact: true }).click();
  await original.getByLabel('Correction', { exact: true }).fill(correction);
  await original.getByRole('button', { name: 'Save correction', exact: true }).click();
  await dawn.getByText('Needs review', { exact: true }).waitFor();
  await dawn.getByRole('button', { name: 'View original', exact: true }).click();
  await original.getByText('Your correction', { exact: true }).waitFor();
  assert.equal(await questionField.count(), 0, 'Corrected originals must not offer an AI question form');
  assert.ok(await original.getByText('This record has a correction. Compare your correction with the saved original.',
    { exact: true }).isVisible());
  assert.equal(await original.locator('.original-text').innerText(), originalBefore);
  assert.ok(await original.getByText(correction, { exact: true }).isVisible());
  assert.equal(await parking.innerText(), parkingBefore);
  if (correctionOnly && report) {
    await original.screenshot({ path: report.replace(/\.json$/, '-correction.png') });
  }

  await end.click();
  await page.locator('#availability').getByText('Available', { exact: true }).waitFor();
  await page.waitForFunction(async () => (await indexedDB.databases())
    .every(({ name }) => !name?.startsWith('memoed-demo-ai-v1:')), undefined, { polling: 200 });
  assert.equal(await answer.count(), 0);
  const nativePromptCalls = await page.evaluate(() => globalThis.demoNativePrompts);
  assert.equal(nativePromptCalls, correctionOnly ? 0 : 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(outside, []);
  const summary = {
    origin: base.origin, observedAt: new Date().toISOString(), sourceCommit, sdkBundleSha256, buildDeclared,
    observed: {
      browser: context.browser().version(), nativePromptCalls, sourceId, originalSha256,
      ...(contextModel && { modelAvailabilityBeforePreparation: contextModel.availability,
        modelPreparationBeforeAdmission: true, question, answer: answerText, reopenedAnswerOriginal: true,
        demoJournalPurged: true }),
      correctedOriginalReopened: true, questionFormHiddenAfterCorrection: true, unaffectedParkingChoice: true,
      hardDeadlineUnchanged: true, outsideHttpOrigins: outside,
    },
  };
  if (report) await writeFile(report, JSON.stringify(summary, null, 2) + '\n');
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (await end.isVisible().catch(() => false)) await end.click({ timeout: 3_000 }).catch(() => {});
  await context.close();
  await browser?.close();
}
