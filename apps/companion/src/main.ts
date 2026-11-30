import { hasJudgeInstallation } from '../../web/src/workspace/chrome-setup.js';
import * as firebaseAi from 'firebase/ai';
import { SDK_VERSION, initializeApp } from 'firebase/app';
import loadWasm from '#memoed-wasm';
import { connectCompanionDocument } from './document.ts';
import { JUDGE_LOCAL_CHANNEL, listenForChromeGoal } from './chrome-goal-channel.ts';
import { runChromeGoal } from './chrome-goal-run.ts';
import { connectDeviceModelPreparation } from './device-model.ts';
import type { TranslatorFactory, TranslatorLike } from './translate-goal.ts';

// Chrome's on-device Translator; a pack this origin has not used reports 'downloadable', and creating it
// needs the user's click. The Continue click therefore creates both directions for a Korean Goal.
// D-24: the submission build leaves this route off (MEMOED_KOREAN_ON_DEVICE); Korean questions then go to the
// consented cloud page only, and no Translator is created.
const koreanOnDevice = MEMOED_KOREAN_ON_DEVICE === true;
const translatorApi = koreanOnDevice ? (globalThis as { Translator?: TranslatorFactory }).Translator : undefined;
let offeredLocale: string | null = null;
let warmed: Promise<[TranslatorLike, TranslatorLike]> | null = null;
const translator: TranslatorFactory | undefined = translatorApi && {
  availability: async options => {
    const state = await translatorApi.availability(options);
    return warmed && state !== 'unavailable' ? 'available' : state;
  },
  create: options => {
    if (!warmed) return translatorApi.create(options);
    return warmed.then(([toEnglish, toKorean]) => (options.sourceLanguage === 'ko' ? toEnglish : toKorean));
  },
};

const output = document.getElementById('session');
const goalSection = document.getElementById('goal');
const question = document.getElementById('question');
const reference = document.getElementById('reference');
const start = document.querySelector<HTMLButtonElement>('#continue');
const cancel = document.querySelector<HTMLButtonElement>('#cancel');
const prepare = document.querySelector<HTMLButtonElement>('#prepare-device');
const preparation = document.getElementById('device-model-state');
const cancelPreparation = prepare && preparation ? connectDeviceModelPreparation(prepare, preparation, {
  firebaseAi,
  isAllowed: MEMOED_JUDGE_WORKSPACE_ORIGIN ? hasJudgeInstallation : undefined,
  createAi: () => {
    if (!MEMOED_LOCAL_FIREBASE_CONFIG) throw new Error('not_configured');
    return firebaseAi.getAI(initializeApp(MEMOED_LOCAL_FIREBASE_CONFIG, 'memoed-chrome-local'));
  },
}) : () => {};

if (MEMOED_CHROME_EXTENSION_ORIGIN && output && goalSection && question && reference && start && cancel) {
  output.textContent = 'Waiting for Memoed.';
  const channel = listenForChromeGoal({
    host: window, extensionOrigin: MEMOED_CHROME_EXTENSION_ORIGIN,
    ...(MEMOED_JUDGE_WORKSPACE_ORIGIN && { workspaceOrigin: MEMOED_JUDGE_WORKSPACE_ORIGIN, channel: JUDGE_LOCAL_CHANNEL }),
    onReady(goal) {
      offeredLocale = goal.locale;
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
        : result?.reason === 'extension_required' ? 'Install Memoed in this Chrome profile to continue.'
        : result ? 'On-device answer unavailable.' : 'This question ended.';
    },
    async run(goal, signal) {
      if (MEMOED_JUDGE_WORKSPACE_ORIGIN && !await hasJudgeInstallation()) {
        return {status: 'deferred', reason: 'extension_required'};
      }
      if (signal.aborted) return {status: 'cancelled', reason: 'cancelled'};
      const config = MEMOED_LOCAL_FIREBASE_CONFIG;
      if (!config) {
        return {status: 'deferred', reason: 'not_configured'};
      }
      const result = await runChromeGoal(goal, signal, {
        process_bytes: loadWasm().process_bytes, firebaseAi, sdkVersion: SDK_VERSION,
        createAi: () => firebaseAi.getAI(initializeApp(config, 'memoed-chrome-local')),
        // Chrome's on-device Translator (ko<->en) for Korean Goals; absent in other browsers.
        translator, koreanOnDevice,
        noCloudGuard: () => document.querySelector('meta[http-equiv="Content-Security-Policy"]')
          ?.getAttribute('content')?.split(';').some(value => value.trim() === "connect-src 'none'") === true,
      });
      if (MEMOED_JUDGE_WORKSPACE_ORIGIN && result.status === 'answered') {
        // runChromeGoal publishes only after observing local execution and zero cloud generation.
        return { ...result, requestedMode: 'only_on_device', selectedMode: 'only_on_device',
          inferenceSource: 'on_device', fallbackObserved: false, cloudMeasured: false };
      }
      return result;
    },
  });
  if (!channel) output.textContent = 'Open the companion from Memoed in Chrome.';
  start.onclick = () => {
    if (!navigator.userActivation.isActive) return;
    start.disabled = true;
    if (offeredLocale === 'ko' && translatorApi && !warmed) {
      warmed = Promise.all([translatorApi.create({ sourceLanguage: 'ko', targetLanguage: 'en' }),
        translatorApi.create({ sourceLanguage: 'en', targetLanguage: 'ko' })]);
      warmed.catch(() => {});
    }
    void channel?.start().catch(() => { output.textContent = 'On-device question failed.'; });
  };
  cancel.onclick = () => {
    cancelPreparation();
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
