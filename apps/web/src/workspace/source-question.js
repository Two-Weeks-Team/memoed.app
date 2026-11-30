import { openChromeGoal } from './open-goal.js';

export const sampleQuestion = 'What does the saved Carmel Beach guide say about morning walks?';
import { readChromeSetup } from './chrome-setup.js';
const reasonMessages = {
  extension_required: 'Install the Memoed judge release in this profile to continue.',
  readiness: 'Prepare the English on-device model and try again.',
  no_grounded_answer: 'There is not enough evidence in this saved passage.',
  sign_in_required: 'Google sign-in is needed for this cloud question.',
  app_check_unavailable: 'The cloud could not verify this browser.',
  enrollment_failed: 'This browser could not be registered for the cloud question.',
  quota_unavailable: 'Cloud capacity is unavailable. Try again later.',
  authority_denied: 'The cloud request was not authorized.',
};

export function createSourceQuestion(confirmInstallation = async () => true) {
  let current;
  let output;
  let mountEvents;
  function clear() {
    const previous = current;
    current = undefined;
    output = undefined;
    mountEvents?.abort();
    previous?.run?.cancel();
  }
  function show(result) {
    if (!output || !result) return;
    output.replaceChildren();
    if (result.status !== 'answered') {
      output.textContent = reasonMessages[result.reason] ?? (result.status === 'cancelled' ? 'Question stopped.' : 'The question could not be answered.');
      return;
    }
    const provenance = document.createElement('strong');
    provenance.textContent = result.inferenceSource === 'on_device' ? 'Answered on this device'
      : result.inferenceSource === 'in_cloud' ? 'Answered in the cloud' : 'Execution location unverified';
    output.append(provenance);
    if (result.cloudMeasured) {
      const measurement = document.createElement('p');
      measurement.textContent = 'Tokens were measured in the cloud.';
      output.append(measurement);
    }
    if (result.requestedMode === 'prefer_on_device' && result.selectedMode === 'only_in_cloud') {
      const selection = document.createElement('p');
      selection.textContent = 'The on-device model was not ready. Memoed selected cloud execution.';
      output.append(selection);
    } else if (result.fallbackObserved === true) {
      const fallback = document.createElement('p');
      fallback.textContent = 'Firebase AI Logic fell back to cloud execution.';
      output.append(fallback);
    }
    for (const line of result.lines) {
      const row = document.createElement('p');
      row.textContent = line;
      output.append(row);
    }
    const original = document.createElement('a');
    original.href = current.url;
    original.target = '_blank';
    original.rel = 'noopener noreferrer';
    original.textContent = 'Open original';
    output.append(original);
  }
  function mount(container, source) {
    const url = source?.url && URL.parse(source.url, location.href);
    const key = source?.excerpt && url && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      ? JSON.stringify([source.id, source.excerpt, source.originalSha256 ?? null]) : null;
    if (!key || current?.key !== key) clear();
    if (!container || !key) return;
    mountEvents?.abort();
    mountEvents = new AbortController();
    current ??= { key, url: url.href, question: source.id.startsWith('src-chrome-') ? sampleQuestion : '', result: null };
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
      <div role="status" data-result></div>`;
    const active = current;
    const input = container.querySelector('input');
    const local = container.querySelector('[data-local]');
    const readiness = container.querySelector('[data-readiness]');
    const prepare = container.querySelector('[data-prepare]');
    output = container.querySelector('[data-result]');
    input.value = active.question;
    input.oninput = () => {
      const previous = active.run;
      active.run = undefined;
      active.question = input.value;
      active.result = null;
      previous?.cancel();
      output.replaceChildren();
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
      const question = input.value.trim().replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, ' ');
      if (!question) { input.focus(); return; }
      if (!await confirmInstallation() || current !== active || !container.isConnected) return;
      active.run?.cancel();
      active.result = null;
      output.textContent = 'Follow the prompts in the Memoed question tab.';
      try {
        const run = openChromeGoal({
          target: new URL(path, location.href).href, channel,
          goal: { id: crypto.randomUUID(), deadline: Date.now() + 90_000, question, excerpt: source.excerpt, locale: 'en' },
          onResult(result) {
            if (current !== active || active.run !== run) return;
            active.run = undefined;
            active.result = result;
            show(result);
          },
        });
        active.run = run;
      } catch {
        output.textContent = 'Allow the Memoed question tab and try again.';
      }
    }
    local.onclick = () => { if (available) start('/workspace/companion/local/', 'memoed-judge-local-v1'); };
    const cloud = container.querySelector('[data-cloud]');
    const cloudPath = document.documentElement.dataset.judgeCloud;
    cloud.hidden = !cloudPath;
    if (cloudPath) cloud.onclick = () => start(cloudPath, 'memoed-judge-cloud-v1');
    container.querySelector('[data-stop]').onclick = () => active.run?.cancel();
    show(active.result);
  }
  return { mount, clear };
}
