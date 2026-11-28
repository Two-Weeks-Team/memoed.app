import { mountDemoSession } from './session.js';
import { clearDemoWorkspace, createDemoWorkspace, renderDemoWorkspace } from './workspace.js';

const root = document.querySelector('#demo');
const space = root.querySelector('#workspace');
const prepare = root.querySelector('#prepare-device');
const modelStatus = root.querySelector('#device-model-state');
let deviceAi;
let cancelPreparation;
let sessionAbort;
const showUnavailable = () => {
  prepare.hidden = true;
  modelStatus.textContent = 'On-device AI is unavailable here. Search and originals still work.';
};
if (!globalThis.LanguageModel) showUnavailable();
else void import('/demo/device-ai.js').then((module) => {
  deviceAi = module;
  cancelPreparation = deviceAi.setupModelPreparation(prepare, modelStatus);
  prepare.disabled = false;
}).catch(showUnavailable);

addEventListener('pagehide', () => sessionAbort?.abort(), { once: true });
mountDemoSession({
  fetch: globalThis.fetch.bind(globalThis),
  root,
  async onAdmitted(lease) {
    cancelPreparation?.();
    const controller = new AbortController();
    sessionAbort = controller;
    void deviceAi?.discardPreviousJournals(lease.generation).catch(() => {});
    space.textContent = 'Opening the sample collection…';
    try {
      const response = await fetch('/demo/corpus.json');
      if (!response.ok) throw new Error('Demo collection unavailable');
      const seed = await response.json();
      if (!await lease.confirm() || controller.signal.aborted) return;
      if (lease.seedRevision !== seed.seedRevision) throw new Error('Collection revision does not match this session');
      const workspace = createDemoWorkspace({
        seed,
        storageNamespace: `${seed.seedRevision}:${lease.generation}`,
        canMutate: lease.canMutate,
      });
      renderDemoWorkspace(space, workspace, lease, {
        signal: controller.signal,
        run: deviceAi && ((goal, signal, role) => deviceAi.askOnDevice(goal, signal, lease.generation, role)),
      });
    } catch {
      if (lease.canMutate()) space.textContent = 'The collection could not be opened. End the demo and try again.';
    }
  },
  onExpired() {
    sessionAbort?.abort();
    sessionAbort = undefined;
    clearDemoWorkspace();
    space.replaceChildren();
  },
});
