import {openCompanion} from './companion.ts';
import type {Reading} from './library.ts';
import type {ChromeGoal, GoalResult} from '../../companion/src/chrome-goal-channel.ts';
import {localizeTree, questionLocale, text, uiLanguage} from '../../companion/src/question-locale.ts';
import type {TextKey} from '../../companion/src/question-locale.ts';

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const library = byId<HTMLOListElement>('readings');
const status = byId('status');
const input = byId<HTMLTextAreaElement>('question');
const ask = byId<HTMLButtonElement>('ask');
const run = byId<HTMLButtonElement>('companion');
const cloud = byId<HTMLButtonElement>('cloud');
const cloudConsent = byId('cloud-consent');
const cloudAgree = byId<HTMLInputElement>('cloud-agree');
const cloudContinue = byId<HTMLButtonElement>('cloud-continue');
const cloudDecline = byId<HTMLButtonElement>('cloud-decline');
const stop = byId<HTMLButtonElement>('stop');
const save = byId<HTMLButtonElement>('save');
const scope = byId('scope');
const evidence = byId('evidence');
const matches = byId('matches');
const answer = byId('answer');
const localNote = byId('local-language-note');
const language = uiLanguage(navigator.language);
const say = (key: TextKey) => text(key, language);
document.documentElement.lang = language;
localizeTree(document, language);

const windowId = (await chrome.windows.getCurrent()).id;
const read = (type: string, fields: Record<string, unknown> = {}) => chrome.runtime.sendMessage({type, windowId, ...fields});
const STATUS_KEYS = new Set<string>(['saved', 'already_saved', 'no_selection', 'permission', 'changed', 'no_page_text',
  'invalid_question', 'reading_missing', 'removed', 'found', 'opened', 'wrong_page', 'missing', 'ambiguous', 'failed']);
let target: Reading | null = null;
let goal: Omit<ChromeGoal, 'deadline'> | null = null;
let active: ReturnType<typeof openCompanion> | null = null;
let attempted = false;
let cloudAttempted = false;
let pending = false;
let questionVersion = 0;
let libraryVersion = 0;

function show(code: string) { status.textContent = say(STATUS_KEYS.has(code) ? code as TextKey : 'failed'); }
async function refresh() {
  const version = ++libraryVersion;
  const result = await read('list');
  if (version !== libraryVersion) return;
  if (result.status !== 'ok') { show('failed'); return; }
  const rows = result.readings as Reading[];
  if (target && !rows.some(row => row.id === target?.id)) editTarget(null);
  library.replaceChildren(...rows.map(card));
  byId('empty').hidden = rows.length !== 0;
}

function button(label: string, handler: () => void) {
  const element = document.createElement('button');
  element.type = 'button';
  element.className = 'btn-link';
  element.textContent = label;
  element.onclick = () => handler();
  return element;
}
function card(reading: Reading) {
  const item = document.createElement('li');
  item.className = 'reading-card';
  const title = document.createElement('div');
  title.className = 'reading-source';
  title.textContent = reading.title || new URL(reading.url).hostname;
  const quote = document.createElement('blockquote');
  quote.className = 'reading-quote';
  quote.textContent = reading.quote;
  const actions = document.createElement('div');
  actions.className = 'reading-actions';
  actions.append(
    button(say('openOriginal'), () => void original(reading.id, 'open')),
    button(say('locatePassage'), () => void original(reading.id, 'locate')),
    button(say('askAboutPassage'), () => { editTarget(reading); input.focus(); }),
    button(say('remove'), () => void remove(reading.id)),
  );
  item.append(title, quote, actions);
  return item;
}
async function original(id: string, type: string) {
  try { show((await read(type, {id})).status); } catch { show('failed'); }
}
async function remove(id: string) {
  try {
    if (target?.id === id) editTarget(null);
    show((await read('remove', {id})).status);
    await refresh();
  } catch { show('failed'); }
}
function clearGoal() {
  questionVersion++;
  active?.cancel();
  active = null;
  goal = null;
  attempted = false;
  cloudAttempted = false;
  run.hidden = true;
  localNote.hidden = true;
  cloud.hidden = true;
  cloudConsent.hidden = true;
  cloudAgree.checked = false;
  cloudContinue.disabled = true;
  delete answer.dataset.route;
  delete answer.dataset.outcome;
  stop.hidden = true;
  evidence.hidden = true;
  delete evidence.dataset.goal;
  delete evidence.dataset.source;
  matches.replaceChildren();
  answer.textContent = '';
  byId<HTMLDetailsElement>('companion-input').open = false;
  byId('companion-excerpt').textContent = '';
}
function editTarget(reading: Reading | null) {
  target = reading;
  clearGoal();
  scope.textContent = reading ? reading.title || new URL(reading.url).hostname : say('currentPage');
  byId('current-page').hidden = reading === null;
}
byId('current-page').onclick = () => editTarget(null);
input.addEventListener('input', clearGoal);
save.onclick = async () => {
  save.disabled = true;
  try {
    show((await read('save')).status);
    await refresh();
  } catch { show('failed'); }
  finally {save.disabled = false;}
};
byId<HTMLFormElement>('question-form').onsubmit = async event => {
  event.preventDefault();
  if (pending) return;
  clearGoal();
  const version = questionVersion;
  pending = true;
  ask.disabled = true;
  status.textContent = say('findingEvidence');
  try {
    const response = await read('question', {id: target?.id, question: input.value.trim()});
    if (version !== questionVersion) return;
    if (response.status !== 'evidence') {show(response.status); return;}
    // The question text sets the run locale; Chrome's UI language only picks strings.
    goal = {id: response.id, question: response.question, excerpt: response.excerpt, locale: questionLocale(response.question)};
    evidence.hidden = false;
    evidence.dataset.goal = response.id;
    evidence.dataset.source = response.readingId ?? '';
    const link = byId('evidence-original');
    link.onclick = () => {
      if (response.readingId) void original(response.readingId, 'open');
      else if (typeof response.sourceUrl === 'string') void chrome.tabs.create({url: response.sourceUrl}).catch(() => show('failed'));
    };
    byId('evidence-title').textContent = response.title || say('readingReference');
    matches.replaceChildren(...response.matches.map((text: string) => {
      const quote = document.createElement('blockquote');
      quote.textContent = text;
      return quote;
    }));
    status.textContent = say(response.matches.length ? 'matchingEvidence' : 'noExactMatch');
    byId('companion-input').hidden = !MEMOED_COMPANION_URL;
    if (MEMOED_COMPANION_URL) byId('companion-excerpt').textContent = response.excerpt;
    // Chrome's on-device model takes no Korean input (Prompt API languages): a Korean question
    // offers only the consented cloud route, with the reason shown.
    const korean = goal.locale === 'ko';
    run.hidden = !MEMOED_COMPANION_URL || korean;
    // The note points to the cloud option, so it shows only when that option exists.
    localNote.hidden = !(korean && MEMOED_COMPANION_CLOUD_URL);
    // Without a cloud route a Korean question has no answer path here: say why.
    if (korean && !MEMOED_COMPANION_CLOUD_URL) answer.textContent = say('languageUnavailable');
    cloud.hidden = !MEMOED_COMPANION_CLOUD_URL;
    if (MEMOED_COMPANION_CLOUD_URL) byId('companion-input').hidden = false;
    if (MEMOED_COMPANION_CLOUD_URL) byId('companion-excerpt').textContent = response.excerpt;
  } catch { show('failed'); }
  finally {pending = false; ask.disabled = false;}
};
/** Route and outcome of the last return, for the extension's own records (D-12a). */
function settle(route: 'local' | 'cloud', result: GoalResult) {
  answer.dataset.route = route;
  answer.dataset.outcome = result.status === 'answered' ? 'answered' : result.status + ':' + result.reason;
}
run.onclick = () => {
  if (!goal || goal.locale !== 'en' || attempted || active) return;
  attempted = true;
  run.hidden = true;
  cloudConsent.hidden = true;
  stop.hidden = false;
  answer.textContent = say('waitingCompanion');
  try {
    active = openCompanion({...goal, deadline: Date.now() + 90_000}, result => {
      stop.hidden = true;
      active = null;
      settle('local', result);
      if (result.status === 'answered') answer.textContent = result.lines.join('\n');
      else if (result.status === 'cancelled') answer.textContent = say('questionStopped');
      else if (result.reason === 'companion_closed') answer.textContent = say('companionClosed');
      else if (result.reason === 'timed_out') answer.textContent = say('companionTimeout');
      else if (result.reason === 'language') answer.textContent = say('languageUnavailable');
      else if (result.reason === 'readiness') answer.textContent = say('readinessUnavailable');
      else answer.textContent = say('localUnavailable');
    });
  } catch {
    stop.hidden = true;
    settle('local', {status: 'failed', reason: 'open_failed'});
    answer.textContent = say('companionOpenFailed');
  }
};
cloud.onclick = () => {
  if (!goal || cloudAttempted || active) return;
  cloudConsent.hidden = false;
  cloudAgree.focus();
};
cloudAgree.onchange = () => { cloudContinue.disabled = !cloudAgree.checked; };
cloudDecline.onclick = () => {
  cloudConsent.hidden = true;
  cloudAgree.checked = false;
  cloudContinue.disabled = true;
  answer.dataset.route = 'cloud';
  answer.dataset.outcome = 'deferred:consent_declined';
  answer.textContent = say('cloudDeclined');
};
cloudContinue.onclick = () => {
  if (!goal || cloudAttempted || active || !cloudAgree.checked) return;
  cloudAttempted = true;
  cloudConsent.hidden = true;
  cloud.hidden = true;
  stop.hidden = false;
  answer.textContent = say('cloudWaiting');
  try {
    active = openCompanion({...goal, deadline: Date.now() + 90_000}, result => {
      stop.hidden = true;
      active = null;
      settle('cloud', result);
      if (result.status === 'answered') answer.textContent = result.lines.join('\n');
      else if (result.reason === 'consent_withdrawn') answer.textContent = say('cloudWithdrawnPanel');
      else if (result.status === 'cancelled') answer.textContent = say('questionStopped');
      else if (result.reason === 'companion_closed') answer.textContent = say('cloudClosed');
      else if (result.reason === 'timed_out') answer.textContent = say('cloudTimeout');
      else if (result.reason === 'authority_denied') answer.textContent = say('cloudDeniedPanel');
      else answer.textContent = say('cloudUnavailablePanel');
    }, 'cloud');
  } catch {
    stop.hidden = true;
    settle('cloud', {status: 'failed', reason: 'open_failed'});
    answer.textContent = say('cloudOpenFailed');
  }
};
stop.onclick = () => active?.cancel();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  if (changes.libraryVersion) void refresh().catch(() => show('failed'));
  const key = 'clipStatus:' + windowId;
  const feedback = changes[key]?.newValue;
  if (typeof feedback === 'string') {
    show(feedback);
    void refresh().catch(() => show('failed'));
  }
});
try { await refresh(); } catch { show('failed'); }
