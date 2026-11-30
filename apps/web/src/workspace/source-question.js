import { openChromeGoal } from './open-goal.js';
import { readChromeSetup } from './chrome-setup.js';
import { comparisonKey, normalizeQuestion, recordComparison } from './judge-comparison.js';

export const sampleQuestion = 'What does the saved Carmel Beach guide say about morning walks?';
const labels = { device: 'On-device only', prefer: 'Firebase AI Logic hybrid', cloud: 'Cloud generation' };
const reasonMessages = {
  extension_required: 'Install the Memoed judge release in this profile to continue.',
  readiness: 'Prepare the English on-device model and try again.',
  no_grounded_answer: 'There is not enough evidence in this saved passage.',
  sign_in_required: 'Google sign-in is needed for this cloud question.',
  app_check_unavailable: 'The cloud could not verify this browser.',
  enrollment_failed: 'This browser could not be registered for the cloud question.',
  quota_unavailable: 'Cloud capacity is unavailable. Try again later.',
  authority_denied: 'The cloud request was not authorized.',
  consent_withdrawn: 'Cloud consent withdrawn.',
};

function appendText(parent, tag, text) {
  const row = document.createElement(tag);
  row.textContent = text;
  parent.append(row);
}

function renderAnswer(parent, title, result) {
  const card = document.createElement('article');
  const location = result.inferenceSource === 'on_device' ? 'Answered on this device'
    : result.inferenceSource === 'in_cloud' ? 'Answered in the cloud' : 'Execution location unverified';
  appendText(card, 'h5', title);
  appendText(card, 'strong', location);
  if (result.cloudMeasured) appendText(card, 'p', 'Tokens were measured in the cloud.');
  if (result.requestedMode === 'prefer_on_device' && result.selectedMode === 'only_in_cloud') {
    appendText(card, 'p', 'The on-device model was not ready. Memoed selected cloud execution.');
  } else if (result.fallbackObserved === true) {
    appendText(card, 'p', 'Firebase AI Logic fell back to cloud execution.');
  }
  for (const line of result.lines) appendText(card, 'p', line);
  parent.append(card);
}

export function createSourceQuestion(confirmInstallation) {
  let current;
  let output;
  let mountEvents;
  function clear() {
    const previous = current;
    current = undefined;
    output?.replaceChildren();
    output = undefined;
    mountEvents?.abort();
    previous?.run?.cancel();
  }
  function render() {
    if (!output || !current) return;
    output.replaceChildren();
    if (current.status) appendText(output, 'p', current.status);
    if (!current.results.size) return;
    const shown = new Set();
    for (const [route, title] of Object.entries(labels)) {
      const result = current.results.get(route);
      if (!result || shown.has(result)) continue;
      shown.add(result);
      renderAnswer(output, result === current.results.get('prefer') && result === current.results.get('cloud')
        ? 'Firebase AI Logic hybrid · cloud generation' : title, result);
    }
    if (!current.results.has('device')) appendText(output, 'p', 'On-device-only answer pending for this passage and question.');
    if (current.cloudEnabled && !current.results.has('prefer')) appendText(output, 'p', 'Firebase AI Logic hybrid answer pending.');
    if (current.cloudEnabled && !current.results.has('cloud')) appendText(output, 'p', 'Cloud generation pending.');
    if (current.results.size === 3) appendText(output, 'p', 'Open the original and locate the saved passage to finish the comparison.');
  }
  function mount(container, source) {
    const key = source ? JSON.stringify([source.chromeReadingId, source.originalSha256, source.excerpt, source.url]) : null;
    if (!key || current?.key !== key) clear();
    if (!container || !key) return;
    mountEvents?.abort();
    mountEvents = new AbortController();
    const sample = source.url === new URL('/samples/carmel-guide', location.href).href;
    current ??= { key, question: sample ? sampleQuestion : '', results: new Map(), status: '' };
    container.innerHTML = `
      <h4>Ask about this reading</h4>
      <label for="source-ai-question">Question</label>
      <input id="source-ai-question" maxlength="300" />
      <div class="rail-actions-row">
        <button type="button" class="btn btn-primary" data-local>On-device only</button>
        <button type="button" class="btn btn-outline" data-cloud hidden>Try hybrid with cloud consent</button>
        <button type="button" class="btn btn-outline" data-stop>Stop question</button>
      </div>
      <p role="status" data-readiness>Checking the English on-device model…</p>
      <a href="/workspace/companion/local/" target="_blank" rel="noopener" data-prepare hidden>Prepare English on-device model</a>
      <p data-cloud-status hidden>Cloud comparison is currently unavailable in this workspace.
        <a href="https://github.com/Two-Weeks-Team/memoed.app/blob/main/docs/evidence/README.md#recorded-firebase-hybrid-runs" target="_blank" rel="noopener">See recorded Firebase AI Logic runs</a>.
      </p>
      <div role="status" data-result></div>`;
    const active = current;
    const input = container.querySelector('input');
    const local = container.querySelector('[data-local]');
    const readiness = container.querySelector('[data-readiness]');
    const prepare = container.querySelector('[data-prepare]');
    output = container.querySelector('[data-result]');
    input.value = active.question;
    input.oninput = () => {
      const same = normalizeQuestion(active.question) === normalizeQuestion(input.value);
      active.question = input.value;
      if (same) return;
      const previous = active.run;
      active.run = undefined;
      active.pending = null;
      active.results.clear();
      active.comparison = null;
      active.status = '';
      previous?.cancel();
      render();
    };
    let available = false;
    async function check() {
      const { model } = await readChromeSetup();
      available = model === 'available';
      if (current !== active || !container.isConnected) return;
      local.disabled = !available;
      readiness.textContent = available ? 'English on-device model ready.'
        : model === 'downloading' ? 'Chrome is downloading the English on-device model.'
        : model === 'downloadable' ? 'Prepare the English on-device model to run this question.'
        : 'Chrome reports that the English model is unavailable. Check the Chrome setup guide.';
      prepare.hidden = available || model === 'downloading';
    }
    local.disabled = true;
    void check();
    window.addEventListener('focus', check, { signal: mountEvents.signal });
    async function start(path, channel) {
      const question = normalizeQuestion(input.value);
      if (!question) { input.focus(); return; }
      const pending = Symbol();
      active.run?.cancel();
      active.pending = pending;
      const stillPending = () => current === active && active.pending === pending && container.isConnected;
      if (!await confirmInstallation() || !stillPending()) return;
      const identity = await comparisonKey(source, question);
      if (!stillPending()) return;
      if (channel === 'memoed-judge-local-v1' && (await readChromeSetup()).model !== 'available') {
        if (stillPending()) active.pending = null;
        void check();
        return;
      }
      if (!stillPending()) return;
      active.pending = null;
      if (identity !== active.comparison) active.results.clear();
      active.comparison = identity;
      active.status = 'Follow the prompts in the Memoed question tab.';
      render();
      try {
        const run = openChromeGoal({
          target: new URL(path, location.href).href, channel,
          goal: { id: crypto.randomUUID(), deadline: Date.now() + 90_000, question, excerpt: source.excerpt, locale: 'en' },
          onResult(result) {
            if (current !== active || active.run !== run || active.comparison !== identity) return;
            active.run = undefined;
            if (result.status === 'answered') {
              recordComparison(active.results, result);
              active.status = result.inferenceSource === 'unknown' ? 'Execution location unverified.' : '';
            } else {
              active.status = reasonMessages[result.reason] ?? (result.status === 'cancelled'
                ? 'Question stopped.' : 'The question could not be answered.');
            }
            render();
          },
        });
        active.run = run;
      } catch {
        active.status = 'Allow the Memoed question tab and try again.';
        render();
      }
    }
    local.onclick = () => { if (available) void start('/workspace/companion/local/', 'memoed-judge-local-v1'); };
    const cloud = container.querySelector('[data-cloud]');
    const cloudPath = document.documentElement.dataset.judgeCloud;
    current.cloudEnabled = Boolean(cloudPath);
    cloud.hidden = !cloudPath;
    container.querySelector('[data-cloud-status]').hidden = Boolean(cloudPath);
    if (cloudPath) cloud.onclick = () => void start(cloudPath, 'memoed-judge-cloud-v1');
    container.querySelector('[data-stop]').onclick = () => {
      if (active.pending) {
        active.pending = null;
        active.status = 'Question stopped.';
        render();
      }
      active.run?.cancel();
    };
    render();
  }
  return { mount, clear };
}
