/** One explicit text Goal per verified companion document. The local channel
 * carries a CloudAI=false Goal and has no Firebase credentials, authority
 * capability or cloud route. The cloud channel is a separate name used only by
 * the separate cloud page (`/cloud/`), so neither page can answer the other's offer. */
export const GOAL_CHANNEL = 'memoed-chrome-goal-v1';
/** The cloud page's own channel (D-13): a cloud result can never answer a local offer. */
export const CLOUD_GOAL_CHANNEL = 'memoed-chrome-cloud-goal-v1';
export const JUDGE_LOCAL_CHANNEL = 'memoed-judge-local-v1';
export const JUDGE_CLOUD_CHANNEL = 'memoed-judge-cloud-v1';
export const JUDGE_EXTENSION_ID = 'oapmbcnpgnghjcnlpmhjigfjfnhmdlgp';
export type GoalChannel = typeof GOAL_CHANNEL | typeof CLOUD_GOAL_CHANNEL | typeof JUDGE_LOCAL_CHANNEL | typeof JUDGE_CLOUD_CHANNEL;
const EXTENSION = /^chrome-extension:\/\/[a-p]{32}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OFFER = 'challenge,channel,deadline,excerpt,id,locale,nonce,question,type';
const CANCEL = 'challenge,channel,id,nonce,type';
const OFFER_WAIT_MS = 10_000;
const MAX_DURATION = 90_000;

export interface ChromeGoal {
  id: string;
  deadline: number;
  question: string;
  excerpt: string;
  locale: 'en' | 'ko';
}
type Offer = ChromeGoal & {nonce: string; challenge: string; origin: string};
export type GoalExecution = {
  requestedMode: 'only_on_device' | 'prefer_on_device' | 'only_in_cloud';
  selectedMode: 'only_on_device' | 'prefer_on_device' | 'only_in_cloud';
  inferenceSource: 'on_device' | 'in_cloud' | 'unknown';
  fallbackObserved: boolean | null;
  cloudMeasured: boolean;
};
export type GoalResult =
  | {status: 'answered'; lines: string[]} & Partial<GoalExecution>
  | {status: 'deferred' | 'cancelled' | 'failed'; reason: string};

export const recordKeys = (value: unknown, keys: string): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === keys;
export const goalId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
/** Match Core's text control-character rule while keeping word boundaries. */
export const normalizeChromeGoalText = (value: string) => value.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, ' ');
function boundedText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && new TextEncoder().encode(value).length <= limit && normalizeChromeGoalText(value) === value;
}
function validOffer(data: Record<string, any>, clock: number): data is typeof data & Offer {
  return goalId(data.id) && goalId(data.nonce) && Number.isSafeInteger(data.deadline)
    && data.deadline > clock && data.deadline - clock <= MAX_DURATION
    && boundedText(data.question, 1024) && boundedText(data.excerpt, 14_000)
    && (data.locale === 'en' || data.locale === 'ko');
}

export function listenForChromeGoal({host, extensionOrigin, workspaceOrigin, onReady, onClose = () => {}, run, channel = GOAL_CHANNEL}: {
  host: Window;
  channel?: GoalChannel;
  extensionOrigin: string;
  workspaceOrigin?: string;
  onReady: (goal: ChromeGoal) => void;
  onClose?: (result?: GoalResult) => void;
  run: (goal: ChromeGoal, signal: AbortSignal) => Promise<GoalResult>;
}) {
  const opener = host.opener as Window | null;
  const judge = channel === JUDGE_LOCAL_CHANNEL || channel === JUDGE_CLOUD_CHANNEL;
  const allowed = new Set([extensionOrigin]);
  if (judge && workspaceOrigin) {
    const origin = URL.parse(workspaceOrigin);
    if (origin?.protocol !== 'https:' || origin.origin !== workspaceOrigin) return null;
    allowed.add(workspaceOrigin);
  }
  if (!EXTENSION.test(extensionOrigin) || !host.isSecureContext || host.location.protocol !== 'https:'
    || host.top !== host.self || !opener || opener === host) return null;

  const challenge = crypto.randomUUID();
  const controller = new AbortController();
  const offerDeadline = Date.now() + OFFER_WAIT_MS;
  let current: Offer | null = null;
  let started = false;
  let closed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;

  function publish(result: GoalResult) {
    try {
      if (!closed && current && host.opener === opener && !opener!.closed && Date.now() < current.deadline) {
        opener!.postMessage({channel, type: 'result', challenge,
          id: current.id, nonce: current.nonce, result}, current.origin);
      }
    } finally {
      close(result);
    }
  }
  function receive(event: MessageEvent) {
    if (closed || !allowed.has(event.origin) || (current && event.origin !== current.origin) || event.source !== opener || host.opener !== opener
      || event.ports?.length || event.data?.channel !== channel || event.data?.challenge !== challenge) return;
    const body: unknown = event.data;
    const now = Date.now();
    if (!current && now >= offerDeadline) { expireOffer(); return; }
    if (!current && recordKeys(body, OFFER) && body.type === 'offer' && validOffer(body, now)) {
      current = {id: body.id, nonce: body.nonce, challenge, origin: event.origin, deadline: body.deadline,
        question: body.question, excerpt: body.excerpt, locale: body.locale};
      clearTimeout(expiry);
      expiry = setTimeout(() => close(), body.deadline - now);
      onReady({id: body.id, deadline: body.deadline, question: body.question, excerpt: body.excerpt, locale: body.locale});
    } else if (current && recordKeys(body, CANCEL) && body.type === 'cancel'
      && body.id === current.id && body.nonce === current.nonce) {
      publish({status: 'cancelled', reason: 'cancelled'});
    }
  }
  function expireOffer() {
    close({status: 'deferred', reason: 'offer_timeout'});
  }
  const pagehide = () => close();
  function close(result?: GoalResult) {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    clearInterval(watch);
    controller.abort();
    current = null;
    host.removeEventListener('message', receive);
    host.removeEventListener('pagehide', pagehide);
    onClose(result);
  }
  host.addEventListener('message', receive);
  host.addEventListener('pagehide', pagehide, {once: true});
  expiry = setTimeout(expireOffer, OFFER_WAIT_MS);
  watch = setInterval(() => { if (host.opener !== opener || opener.closed) close(); }, 500);
  try { for (const origin of allowed) opener.postMessage({channel, type: 'ready', challenge}, origin); }
  catch { close(); return null; }
  return {
    close,
    async start() {
      if (started || closed || !current || Date.now() >= current.deadline || host.opener !== opener) return;
      started = true;
      const {id, deadline, question, excerpt, locale} = current;
      let result: GoalResult;
      try { result = await run({id, deadline, question, excerpt, locale}, controller.signal); }
      catch { result = {status: 'failed', reason: 'local_run_failed'}; }
      publish(result);
    },
    cancel(reason: 'cancelled' | 'consent_withdrawn' = 'cancelled') {publish({status: 'cancelled', reason});},
  };
}
