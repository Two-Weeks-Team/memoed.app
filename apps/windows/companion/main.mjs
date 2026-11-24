import * as ai from 'firebase/ai';
import { deleteApp, initializeApp, SDK_VERSION } from 'firebase/app';
import { getToken, initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { getAuth, inMemoryPersistence, setPersistence, signInWithEmailAndPassword } from 'firebase/auth';
import { createCompanionSession, createServerCapabilityVerifier, describeSession, openCompanionStore, requesterKey } from '../../companion/src/sdk-session.ts';
import { decode, encode, mailboxKey, open, seal } from './mailbox-crypto.mjs';
import { authority, companionSigner } from './transport.mjs';

const form = document.querySelector('form');
const message = document.querySelector('#status');
const submit = document.querySelector('#execute');
const connect = document.querySelector('#connect');
const enroll = document.querySelector('#sign-intent');
let app;
let store;
let session;
let busy = false;
let connected;
let activeHandoff;

async function connectWorkspace(keys) {
  connect.disabled = true;
  submit.disabled = true;
  connected = undefined;
  activeHandoff = undefined;
  const passwordInput = document.querySelector('#password');
  const password = passwordInput.value;
  passwordInput.value = '';
  message.textContent = 'Checking workspace sign-in…';
  try {
    if (app) await deleteApp(app);
    app = undefined;
    const { firebase, siteKey, subject, verificationKeys } = JSON.parse(document.querySelector('#enrollment').value);
    if (subject.companionOrigin !== location.origin || subject.context !== 'windows_runtime'
        || !firebase.projectId || firebase.projectId.startsWith('demo-') || typeof siteKey !== 'string' || !siteKey) throw new Error('provisioning');
    app = initializeApp(firebase, 'memoed-windows-companion');
    const auth = getAuth(app);
    await setPersistence(auth, inMemoryPersistence);
    const { user } = await signInWithEmailAndPassword(auth, document.querySelector('#email').value, password);
    if (user.uid !== subject.ownerId) throw new Error('owner');
    const appCheck = initializeAppCheck(app, { provider: new ReCaptchaEnterpriseProvider(siteKey), isTokenAutoRefreshEnabled: false });
    await getToken(appCheck);
    const relay = authority({ subject, signingKey: keys.privateKey,
      tokens: async () => ({ auth: await user.getIdToken(), appCheck: (await getToken(appCheck)).token }) });
    const trusted = new Map(await Promise.all(verificationKeys.map(async ({ keyId, spki }) => [keyId,
      await crypto.subtle.importKey('spki', decode(spki, 91, 91), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])])));
    connected = { relay, subject, verifier: createServerCapabilityVerifier({ subject, keys: trusted }) };
    submit.disabled = false;
    message.textContent = 'Workspace connected. Paste the one-time key and execute the approved request.';
  } catch {
    message.textContent = 'Workspace sign-in or App Check is unavailable.';
  } finally { connect.disabled = false; }
}

function watchCancellation({ relay, capability, effect, nonce, subject, store }) {
  const current = new AbortController();
  async function watch() {
    while (!current.signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (current.signal.aborted) return;
      let closed;
      try { closed = (await relay.execute({ operation: 'mailbox_watch', nonce })).state === 'closed'; }
      catch (error) {
        if (error.status !== 401 && error.status !== 403) return;
        closed = true;
      }
      if (current.signal.aborted) return;
      if (!closed) continue;
      try { await store.cancel(effect.id, Date.now(), await requesterKey({ origin: subject.origin, context: subject.context }, capability)); }
      catch { /* The relay still withholds the result. */ }
      return;
    }
  }
  void watch();
  return () => current.abort();
}

async function setup() {
  const report = await describeSession({ firebaseAi: ai, sdkVersion: SDK_VERSION });
  if (!report.executable || location.protocol !== 'https:') throw new Error('unavailable');
  const keys = await companionSigner();
  document.querySelector('#public-key').value = encode(new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey)));
  connect.disabled = enroll.disabled = false;
  connect.addEventListener('click', () => { if (!busy) void connectWorkspace(keys); });
  enroll.addEventListener('click', async () => {
    try {
      const { intentId, fingerprint, challenge, expiresAtMs } = JSON.parse(document.querySelector('#intent').value);
      if (!/^[a-f0-9-]{36}$/u.test(intentId) || !/^[a-f0-9]{64}$/u.test(fingerprint) || decode(challenge, 32, 32).length !== 32
          || !Number.isSafeInteger(expiresAtMs) || Date.now() >= expiresAtMs) throw new Error('intent');
      const claim = new TextEncoder().encode(JSON.stringify(['memoed-provisioning@1', 'companion', intentId, fingerprint, challenge, expiresAtMs]));
      const signed = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, claim);
      document.querySelector('#signature').value = encode(new Uint8Array(signed));
    } catch { document.querySelector('#signature').value = ''; message.textContent = 'The pairing intent is invalid or expired.'; }
  });
  message.textContent = 'Pair this Chrome session with the Windows requester before running an effect.';
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !connected || navigator.userActivation?.isActive !== true) return;
    busy = true;
    submit.disabled = connect.disabled = true;
    message.textContent = 'Checking the paired request…';
    const codeInput = document.querySelector('#handoff-key');
    const code = codeInput.value.trim();
    codeInput.value = '';
    let stopWatching;
    try {
      const { relay, subject, verifier } = connected;
      if (code) activeHandoff = { key: await mailboxKey(code), runId: null, expiresAtMs: Date.now() + 90_000 };
      if (!activeHandoff) throw new Error('handoff');
      if (Date.now() >= activeHandoff.expiresAtMs) { activeHandoff = undefined; throw new Error('handoff expired'); }
      const { key } = activeHandoff;
      const packet = await relay.execute({ operation: 'mailbox_peek' });
      if (packet.state !== 'queued') throw new Error('no request');
      const { capability, envelope } = packet;
      if (activeHandoff.runId !== null && activeHandoff.runId !== capability.runId) throw new Error('handoff run');
      const effect = await open(key, capability, 'request', envelope);
      if (effect.request?.media || capability.requestedMode === 'only_on_device') throw new Error('unsupported effect');
      store = await openCompanionStore({ ownerId: subject.ownerId });
      session = await createCompanionSession({ ownerId: subject.ownerId, firebaseAi: ai, sdkVersion: SDK_VERSION, store, verifier,
        createAi: () => ai.getAI(app, { backend: new ai.GoogleAIBackend() }),
        async authorizeServerDispatch({ capability: verified }) {
          if (verified.nonce !== capability.nonce) return { dispatch: false };
          const decision = await relay.execute({ operation: 'mailbox_admit', nonce: verified.nonce });
          if (decision.dispatch) stopWatching = watchCancellation({ relay, capability, effect, nonce: verified.nonce, subject, store });
          return decision;
        },
      });
      const result = await session.execute({ capability, effect }, { origin: subject.origin, context: subject.context });
      if (result.status !== 'executed' && result.status !== 'withheld') throw new Error('no outcome');
      activeHandoff.runId = capability.runId;
      activeHandoff.expiresAtMs = Math.min(activeHandoff.expiresAtMs, capability.deadlineMs);
      const sealed = await seal(key, capability, 'result', result);
      const returned = await relay.execute({ operation: 'mailbox_return', nonce: capability.nonce, envelope: sealed });
      message.textContent = returned.state === 'ready' ? 'Stage sent to Memoed. Use Execute to run the next ready stage, or view the answer in Windows.' : 'The handoff closed before its outcome returned.';
    } catch {
      message.textContent = 'The paired request could not be completed. Check the Windows app for its state.';
    } finally {
      stopWatching?.();
      session?.dispose();
      store?.close();
      store = session = undefined;
      submit.disabled = connect.disabled = busy = false;
    }
  });
}

addEventListener('pagehide', () => { store?.close(); session?.dispose(); });
setup().catch(() => { message.textContent = 'Open this page as a secure top-level document in Google Chrome.'; });
