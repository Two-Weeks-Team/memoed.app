import { mountDemoSession } from './session.js';
import { clearDemoWorkspace, createDemoWorkspace, renderDemoWorkspace } from './workspace.js';

const root = document.querySelector('#demo');
const space = root.querySelector('#workspace');
mountDemoSession({
  fetch: globalThis.fetch.bind(globalThis),
  root,
  async onAdmitted(lease) {
    space.textContent = 'Opening the sample collection…';
    try {
      const response = await fetch('/demo/corpus.json');
      if (!response.ok) throw new Error('Demo collection unavailable');
      const seed = await response.json();
      if (!await lease.confirm()) return;
      if (lease.seedRevision !== seed.seedRevision) throw new Error('Collection revision does not match this session');
      const workspace = createDemoWorkspace({
        seed,
        storageNamespace: `${seed.seedRevision}:${lease.generation}`,
        canMutate: lease.canMutate,
      });
      renderDemoWorkspace(space, workspace, lease);
    } catch {
      if (lease.canMutate()) space.textContent = 'The collection could not be opened. End the demo and try again.';
    }
  },
  onExpired() {
    clearDemoWorkspace();
    space.replaceChildren();
  },
});
