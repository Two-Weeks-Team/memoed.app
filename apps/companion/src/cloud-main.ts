/** The Chrome cloud page (`/cloud/`, D-13). It is a separate document from the
 * on-device Companion: the on-device page keeps `connect-src 'none'` and its
 * no-cloud guard, while this page may reach Firebase and the Memoed authority.
 * Nothing leaves this page before the user ticks consent and clicks Send; the
 * Firebase app, App Check and Auth are created only then. The page records no
 * measurement event (D-12a: the extension owns them).
 *
 * Hybrid (D-21, chrome-hybrid-contract.md): "Answer on this device first"
 * starts checked. With consent given, the Goal runs PREFER_ON_DEVICE through the official
 * SDK under the same server authority, and the page shows which side answered
 * from the SDK's inferenceSource. */
import { hasJudgeInstallation } from '../../web/src/workspace/chrome-setup.js';
import * as firebaseAi from 'firebase/ai';
import { SDK_VERSION, initializeApp } from 'firebase/app';
import type { FirebaseApp } from 'firebase/app';
import { ReCaptchaEnterpriseProvider, getToken, initializeAppCheck } from 'firebase/app-check';
import type { AppCheck } from 'firebase/app-check';
import { GoogleAuthProvider, browserPopupRedirectResolver, indexedDBLocalPersistence, initializeAuth, signInWithPopup, signOut } from 'firebase/auth';
import type { Auth } from 'firebase/auth';
import loadWasm from '#memoed-wasm';
import { CLOUD_GOAL_CHANNEL, JUDGE_CLOUD_CHANNEL, listenForChromeGoal } from './chrome-goal-channel.ts';
import type { GoalResult } from './chrome-goal-channel.ts';
import { runChromeGoal } from './chrome-goal-run.ts';
import { runCloudGoal } from './cloud/cloud-goal-run.ts';
import { runHybridGoal } from './cloud/hybrid-goal-run.ts';
import type { CloudTrace } from './cloud/cloud-goal-run.ts';
import { createWebAuthority, deviceKey, enrollWebDevice, httpsSend, signDeviceReceipt, type Send } from './cloud/web-authority.ts';
import { openDeviceStore } from './cloud/web-device-store.ts';
import type { WebRegistration } from './cloud/web-device-store.ts';
import { localizeTree, text, uiLanguage } from './question-locale.ts';
import { connectDeviceModelPreparation } from './device-model.ts';
import type { TextKey } from './question-locale.ts';

const WORKSPACE = 'chrome-cloud-v1';
const judgeOrigin = MEMOED_JUDGE_WORKSPACE_ORIGIN;
const installed = judgeOrigin ? hasJudgeInstallation : undefined;
const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const output = byId('session');
const goalSection = byId('goal');
const question = byId('question');
const reference = byId('reference');
const consentBox = byId<HTMLInputElement>('consent');
const send = byId<HTMLButtonElement>('send');
const withdraw = byId<HTMLButtonElement>('withdraw');
const cancel = byId<HTMLButtonElement>('cancel');
const preferDevice = byId<HTMLInputElement>('prefer-device');
const routeText = byId('route');
const language = uiLanguage(navigator.language);
const say = (key: TextKey) => text(key, language);
document.documentElement.lang = language;
localizeTree(document, language);
const cancelPreparation = connectDeviceModelPreparation(byId<HTMLButtonElement>('prepare-device'), byId('device-model-state'), {
  firebaseAi,
  isAllowed: MEMOED_JUDGE_WORKSPACE_ORIGIN ? hasJudgeInstallation : undefined,
  createAi: () => {
    if (!MEMOED_LOCAL_FIREBASE_CONFIG) throw new Error('not_configured');
    return firebaseAi.getAI(initializeApp(MEMOED_LOCAL_FIREBASE_CONFIG, 'memoed-chrome-local'));
  },
});

let consented = false;
let lastTrace: CloudTrace | null = null;
/** Which side answered, from the SDK's inferenceSource (never from the requested mode). */
function showRoute(trace: CloudTrace | null) {
  const key: TextKey | null = trace?.provenance === 'on_device' ? 'answeredOnDevice'
    : trace?.provenance === 'in_cloud' ? (trace.requestedMode === 'prefer_on_device' && trace.selectedMode === 'only_in_cloud' ? 'answeredInCloudNotReady' : 'answeredInCloud')
    : null;
  routeText.hidden = !key;
  routeText.textContent = key ? say(key) : '';
  if (trace?.provenance) routeText.dataset.provenance = trace.provenance; else delete routeText.dataset.provenance;
}
/** This document's no-cloud guard, as the on-device page reads it. The cloud page's CSP allows Firebase, so it never holds here. */
const noCloudGuard = () => document.querySelector('meta[http-equiv="Content-Security-Policy"]')
  ?.getAttribute('content')?.split(';').some(value => value.trim() === "connect-src 'none'") === true;
let firebase: { app: FirebaseApp; auth: Auth; appCheck: AppCheck } | null = null;

/** Created on the Send click only, so loading this page contacts nobody. */
function startFirebase() {
  if (firebase) return firebase;
  const options = MEMOED_LOCAL_FIREBASE_CONFIG!;
  const host = location.hostname;
  // Hosting serves /__/auth/ on its own domains; keep the auth handler same-origin there.
  const authDomain = host === options.projectId + '.web.app' || host === options.projectId + '.firebaseapp.com'
    ? location.host : options.projectId + '.firebaseapp.com';
  const app = initializeApp({ ...options, authDomain }, 'memoed-chrome-cloud');
  if (MEMOED_APPCHECK_DEBUG) (globalThis as { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
  // D-15: the console no longer registers reCAPTCHA v3 (classic); the Web app uses reCAPTCHA Enterprise.
  const appCheck = initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(MEMOED_CLOUD_OPTIONS!.appCheckSiteKey), isTokenAutoRefreshEnabled: false });
  // The Google sign-in is kept for this origin (IndexedDB): each cloud question opens a new tab, and a
  // session-only sign-in would ask again every time, often past the question's 90 s deadline.
  const auth = initializeAuth(app, { persistence: indexedDBLocalPersistence, popupRedirectResolver: browserPopupRedirectResolver });
  firebase = { app, auth, appCheck };
  return firebase;
}

async function credentials() {
  const { auth, appCheck } = firebase!;
  const user = auth.currentUser;
  if (!user) throw Object.assign(new Error('sign_in_required'), { code: 'sign_in_required' });
  const [idToken, check] = await Promise.all([user.getIdToken(), getToken(appCheck, false)]);
  return { idToken, appCheck: check.token };
}

async function registration(ownerId: string, sendAuthority: Send) {
  const store = await openDeviceStore();
  try {
    const record = await store.ensureKey();
    const key = await deviceKey(record.keyPair);
    const options = MEMOED_CLOUD_OPTIONS!;
    const current = record.registration;
    if (current && current.ownerId === ownerId && current.publicKey === key.publicKey
      && current.authorityOrigin === options.authorityOrigin && current.firebaseAppId === MEMOED_LOCAL_FIREBASE_CONFIG!.appId
      && current.policies.plan.id === options.policies.plan.id && current.policies.explain.id === options.policies.explain.id) {
      return { key, registration: current };
    }
    const sessionId = 'web-' + crypto.randomUUID();
    const enrolled = await enrollWebDevice({ ownerId, workspaceId: WORKSPACE, sessionId, firebaseAppId: MEMOED_LOCAL_FIREBASE_CONFIG!.appId,
      key, credentials: await credentials(), send: sendAuthority });
    const saved: WebRegistration = { ownerId, workspaceId: WORKSPACE, sessionId, requesterId: enrolled.requesterId, generation: enrolled.generation,
      firebaseAppId: enrolled.firebaseAppId, authorityOrigin: options.authorityOrigin, publicKey: key.publicKey, policies: options.policies };
    await store.saveRegistration(saved);
    return { key, registration: saved };
  } finally { store.close(); }
}

const RESULT_KEYS = new Set<string>(['answered', 'cancelled', 'consent_withdrawn', 'consent_required', 'sign_in_required',
  'extension_required', 'quota_unavailable', 'app_check_unavailable', 'enrollment_failed', 'authority_denied', 'offer_timeout']);
const message = (code: string) => say(RESULT_KEYS.has(code) ? code as TextKey : 'cloudUnavailable');
const failed = (reason: string): GoalResult => ({ status: 'failed', reason });

if (!MEMOED_CHROME_EXTENSION_ORIGIN || !MEMOED_LOCAL_FIREBASE_CONFIG || !MEMOED_CLOUD_OPTIONS) {
  output.textContent = say('notConfigured');
} else {
  output.textContent = say('waitingMemoed');
  const channel = listenForChromeGoal({
    host: window, extensionOrigin: MEMOED_CHROME_EXTENSION_ORIGIN,
    ...(judgeOrigin ? { workspaceOrigin: judgeOrigin, channel: JUDGE_CLOUD_CHANNEL } : { channel: CLOUD_GOAL_CHANNEL }),
    onReady(goal) {
      question.textContent = goal.question;
      question.lang = goal.locale;
      reference.textContent = goal.excerpt;
      goalSection.hidden = false;
      output.textContent = say('reviewDecide');
    },
    onClose(result) {
      goalSection.hidden = true;
      question.textContent = '';
      reference.textContent = '';
      // Stop/deadline ends progress, but may still require signed reservation cleanup.
      // Explicit withdrawal clears consent in its own handler before closing.
      if (result?.status === 'answered' || result?.reason === 'consent_withdrawn') consented = false;
      output.textContent = result ? message(result.status === 'answered' ? 'answered' : result.reason) : say('questionEnded');
      showRoute(result?.status === 'answered' ? lastTrace : null);
    },
    async run(goal, signal) {
      if (installed && !await installed()) {
        return {status: 'deferred', reason: 'extension_required'};
      }
      const isCurrent = () => consented && !signal.aborted && Date.now() < goal.deadline;
      const cancelled = (): GoalResult => ({status: 'cancelled', reason: consented ? 'cancelled' : 'consent_withdrawn'});
      if (!isCurrent()) return cancelled();
      // Runs inside the Send click: sign-in opens its popup within that activation.
      const { auth } = startFirebase();
      try {
        // initializeAuth restores a kept sign-in asynchronously: wait for it, or a signed-in
        // user is asked again on every question.
        await auth.authStateReady();
        if (!isCurrent()) return cancelled();
        if (!auth.currentUser) await signInWithPopup(auth, new GoogleAuthProvider());
      } catch (error) {
        if (!isCurrent()) return cancelled();
        // Firebase error code only (e.g. auth/popup-closed-by-user), for the evidence runner.
        const code = (error as { code?: unknown })?.code;
        document.body.dataset.signInError = typeof code === 'string' ? code.slice(0, 64) : 'unknown';
        return failed('sign_in_required');
      }
      if (!isCurrent()) return cancelled();
      if (installed && !await installed()) return failed('extension_required');
      if (!isCurrent()) return cancelled();
      try { await credentials(); } catch { return isCurrent() ? failed('app_check_unavailable') : cancelled(); }
      if (!isCurrent()) return cancelled();
      const ownerId = auth.currentUser!.uid;
      const authorityOrigin = judgeOrigin ?? MEMOED_CLOUD_OPTIONS!.authorityOrigin;
      const sendAuthority = httpsSend(authorityOrigin, fetch, { deadline: goal.deadline, signal }, !!judgeOrigin);
      let device;
      try { device = await registration(ownerId, sendAuthority); } catch { return isCurrent() ? failed('enrollment_failed') : cancelled(); }
      if (!isCurrent()) return cancelled();
      if (installed && !await installed()) return failed('extension_required');
      if (!isCurrent()) return cancelled();
      const { key, registration: reg } = device;
      output.textContent = say('sending');
      const authority = createWebAuthority({ ownerId, workspaceId: reg.workspaceId, sessionId: reg.sessionId, key, credentials,
        send: sendAuthority,
        cleanupSend: httpsSend(authorityOrigin, fetch, undefined, !!judgeOrigin),
        requireCurrent: () => {
          if (!consented) throw Object.assign(new Error('consent_withdrawn'), { code: 'consent_withdrawn' });
          if (auth.currentUser?.uid !== ownerId) throw Object.assign(new Error('authority_denied'), { code: 'authority_denied' });
        } });
      // Counts and identifiers only (no text, tokens or keys), for the evidence runner.
      const trace: CloudTrace = { runId: null, permits: 0, claims: 0, dispatches: 0, sentAtMs: null, verified: 0, settled: null, provenance: null, model: null, error: null };
      lastTrace = trace;
      const process_bytes = loadWasm().process_bytes;
      const host = {
        process_bytes, firebaseAi, sdkVersion: SDK_VERSION, authority, registration: reg,
        createAi: () => firebaseAi.getAI(firebase!.app, { backend: new firebaseAi.GoogleAIBackend(), useLimitedUseAppCheckTokens: true }),
        signReceipt: (values: Parameters<typeof signDeviceReceipt>[1]) => signDeviceReceipt(key, values),
        consented: () => consented, installed,
      };
      try {
        const result = !preferDevice.checked ? await runCloudGoal(goal, signal, host, trace) : await runHybridGoal(goal, signal, {
          ...host,
          // Without consent the request is ONLY_ON_DEVICE: the existing local run, which needs this
          // document's no-cloud guard (absent on this page) and so sends nothing.
          runLocal: (local, localSignal) => runChromeGoal(local, localSignal, {
            process_bytes, firebaseAi, sdkVersion: SDK_VERSION, noCloudGuard,
            createAi: () => firebaseAi.getAI(initializeApp(MEMOED_LOCAL_FIREBASE_CONFIG!, 'memoed-chrome-local')),
          }),
        }, trace);
        if (!judgeOrigin) return result;
        if (result.status !== 'answered') {
          if (result.status !== 'cancelled' && trace.sdkFailure?.causeCode?.startsWith('appCheck/')) {
            return failed('app_check_unavailable');
          }
          return result.status !== 'cancelled' && trace.sdkFailure?.httpStatus === 429 ? failed('quota_unavailable') : result;
        }
        if (trace.settled !== true) return failed('outcome_not_durable');
        if (!trace.requestedMode || (trace.selectedMode !== 'prefer_on_device' && trace.selectedMode !== 'only_in_cloud')) {
          return failed('cloud_run_failed');
        }
        return { ...result, requestedMode: trace.requestedMode, selectedMode: trace.selectedMode,
          inferenceSource: trace.provenance ?? 'unknown', fallbackObserved: trace.fallbackObserved ?? null,
          cloudMeasured: trace.cloudMeasured === true };
      } finally {
        document.body.dataset.cloudTrace = JSON.stringify(trace);
      }
    },
  });
  if (!channel && judgeOrigin) output.textContent = say('openFromMemoed');
  if (!channel && !judgeOrigin) {
    // Opened directly (not from Memoed): only account controls. Firebase starts on a click, and
    // signing in sends no question or reading. The sign-in stays for this origin (IndexedDB).
    output.textContent = say('openFromMemoed');
    const account = byId('account');
    const signIn = byId<HTMLButtonElement>('sign-in');
    const signOutButton = byId<HTMLButtonElement>('sign-out');
    const accountText = byId('account-text');
    const showAccount = (signedIn: boolean) => {
      signIn.hidden = signedIn;
      signOutButton.hidden = !signedIn;
      accountText.textContent = say(signedIn ? 'accountSignedIn' : 'accountIntro');
    };
    account.hidden = false;
    signIn.onclick = async () => {
      const { auth } = startFirebase();
      try {
        await auth.authStateReady();
        if (!auth.currentUser) await signInWithPopup(auth, new GoogleAuthProvider());
        showAccount(true);
      } catch (error) {
        const code = (error as { code?: unknown })?.code;
        document.body.dataset.signInError = typeof code === 'string' ? code.slice(0, 64) : 'unknown';
        accountText.textContent = say('sign_in_required');
      }
    };
    signOutButton.onclick = async () => {
      await signOut(startFirebase().auth).catch(() => {});
      showAccount(false);
      accountText.textContent = say('accountSignedOut');
    };
  }
  consentBox.onchange = () => { send.disabled = !consentBox.checked; };
  send.onclick = () => {
    if (!navigator.userActivation.isActive || !consentBox.checked) return;
    consented = true;
    send.disabled = true;
    consentBox.disabled = true;
    preferDevice.disabled = true;
    withdraw.hidden = false;
    void channel?.start().catch(() => { output.textContent = say('cloudFailed'); });
  };
  withdraw.onclick = () => {
    cancelPreparation();
    consented = false;
    document.body.dataset.revokedAtMs = String(Date.now());
    withdraw.disabled = true;
    // The run sees the withdrawal before its next server write or SDK call, and
    // the in-flight SDK signal is aborted. Memoed receives the withdrawal, not a Stop.
    channel?.cancel('consent_withdrawn');
    output.textContent = say('consent_withdrawn');
  };
  cancel.onclick = () => {
    cancelPreparation();
    send.disabled = true;
    cancel.disabled = true;
    channel?.cancel();
    output.textContent = say('cancelled');
  };
}
