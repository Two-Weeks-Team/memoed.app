import * as firebaseAi from 'firebase/ai';
import { SDK_VERSION, initializeApp } from 'firebase/app';
import loadWasm from '#memoed-wasm';
import { DEMO_JOURNAL_PREFIX, runChromeGoal } from './chrome-goal-run.ts';
import type { DemoTextRole } from './chrome-goal-run.ts';
import { connectDeviceModelPreparation } from './device-model.ts';
import type { ChromeGoal } from './chrome-goal-channel.ts';

// The pinned SDK requires nonempty options when constructing a model. These
// local-only placeholders identify no Firebase project and grant no access.
const createAi = () => firebaseAi.getAI(initializeApp({
  apiKey: 'local-only',
  appId: 'memoed-demo-local',
  projectId: 'memoed-demo-local',
}, 'memoed-demo-local'));

export async function discardPreviousJournals(generation: number) {
  const current = DEMO_JOURNAL_PREFIX + generation + ':';
  for (const { name } of await indexedDB.databases()) {
    if (name?.startsWith(DEMO_JOURNAL_PREFIX) && !name.startsWith(current)) indexedDB.deleteDatabase(name);
  }
}

export function setupModelPreparation(button: HTMLButtonElement, status: HTMLElement) {
  return connectDeviceModelPreparation(button, status, { firebaseAi, createAi });
}

export async function askOnDevice(goal: ChromeGoal, signal: AbortSignal, generation: number, role: DemoTextRole) {
  return runChromeGoal(goal, signal, {
    firebaseAi, createAi, sdkVersion: SDK_VERSION,
    process_bytes: loadWasm().process_bytes,
    demo: { generation, role },
    noCloudGuard: () =>
      document.querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute('content')?.split(';')
        .find((directive) => directive.trim().startsWith('connect-src '))?.trim() === "connect-src 'self'",
  });
}
