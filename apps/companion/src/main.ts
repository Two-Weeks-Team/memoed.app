import * as firebaseAi from 'firebase/ai';
import { SDK_VERSION, initializeApp } from 'firebase/app';
import loadWasm from '#memoed-wasm';
import { connectCompanionDocument } from './document.ts';
import { listenForChromeGoal } from './chrome-goal-channel.ts';
import { runChromeGoal } from './chrome-goal-run.ts';

const output = document.getElementById('session');
const goalSection = document.getElementById('goal');
const question = document.getElementById('question');
const reference = document.getElementById('reference');
const start = document.querySelector<HTMLButtonElement>('#continue');
const cancel = document.querySelector<HTMLButtonElement>('#cancel');

if (MEMOED_CHROME_EXTENSION_ORIGIN && output && goalSection && question && reference && start && cancel) {
  output.textContent = 'Waiting for Memoed.';
  const channel = listenForChromeGoal({
    host: window, extensionOrigin: MEMOED_CHROME_EXTENSION_ORIGIN,
    onReady(goal) {
      question.textContent = goal.question;
      reference.textContent = goal.excerpt;
      goalSection.hidden = false;
      output.textContent = 'Review the reading before continuing.';
    },
    onClose(result) {
      goalSection.hidden = true;
      question.textContent = '';
      reference.textContent = '';
      output.textContent = result?.status === 'answered' ? 'Answer returned to Memoed.'
        : result?.status === 'cancelled' ? 'Question stopped.'
        : result?.reason === 'offer_timeout' ? 'No question arrived from Memoed.'
        : result ? 'On-device answer unavailable.' : 'This question ended.';
    },
    async run(goal, signal) {
      const config = MEMOED_LOCAL_FIREBASE_CONFIG;
      if (!config) {
        return {status: 'deferred', reason: 'not_configured'};
      }
      const result = await runChromeGoal(goal, signal, {
        process_bytes: loadWasm().process_bytes, firebaseAi, sdkVersion: SDK_VERSION,
        createAi: () => firebaseAi.getAI(initializeApp(config, 'memoed-chrome-local')),
        noCloudGuard: () => document.querySelector('meta[http-equiv="Content-Security-Policy"]')
          ?.getAttribute('content')?.split(';').some(value => value.trim() === "connect-src 'none'") === true,
      });
      return result;
    },
  });
  if (!channel) output.textContent = 'Open the companion from Memoed in Chrome.';
  start.onclick = () => {
    if (!navigator.userActivation.isActive) return;
    start.disabled = true;
    void channel?.start().catch(() => { output.textContent = 'On-device question failed.'; });
  };
  cancel.onclick = () => {
    start.disabled = true;
    cancel.disabled = true;
    channel?.cancel();
    output.textContent = 'Question stopped.';
  };
} else {
try {
  const { report } = await connectCompanionDocument({
    host: window,
    firebaseAi,
    sdkVersion: SDK_VERSION,
    provision: () => null,
  });
  if (output) output.textContent = report.executable
    ? 'This companion is ready to be configured for Memoed.'
    : 'This browser does not meet the companion requirements.';
} catch {
  // SDK errors may contain request or authentication data.
  if (output) output.textContent = 'Session report unavailable.';
}
}
