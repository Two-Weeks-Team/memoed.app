import {openCompanion} from './companion.ts';
import type {Reading} from './library.ts';
import type {ChromeGoal, GoalResult} from '../../companion/src/chrome-goal-channel.ts';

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

const windowId = (await chrome.windows.getCurrent()).id;
const read = (type: string, fields: Record<string, unknown> = {}) => chrome.runtime.sendMessage({type, windowId, ...fields});
const labels: Record<string, string> = {
  saved: 'Saved to Memoed.', already_saved: 'Already saved in Memoed.',
  no_selection: 'Select a short passage within one paragraph.',
  permission: 'Click the Memoed toolbar button on an ordinary web page to grant access.',
  changed: 'The page changed. Select the passage or ask again.',
  no_page_text: 'No readable article text was available on this page.',
  invalid_question: 'Enter a shorter question.',
  reading_missing: 'This saved reading is no longer available.',
  removed: 'Reading removed.',
  found: 'Original passage highlighted.',
  opened: 'Original page opened. Click the Memoed toolbar button, then Locate passage.',
  wrong_page: 'Open the saved URL before locating the passage.',
  missing: 'The saved passage or its context changed. Your saved copy is still available.',
  ambiguous: 'Multiple passages match. Memoed left the page unhighlighted.',
  failed: 'Memoed could not finish this action.',
};
let target: Reading | null = null;
let goal: Omit<ChromeGoal, 'deadline'> | null = null;
let active: ReturnType<typeof openCompanion> | null = null;
let attempted = false;
let cloudAttempted = false;
let pending = false;
let questionVersion = 0;
let libraryVersion = 0;

function show(code: string) { status.textContent = labels[code] ?? labels.failed; }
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
    button('Open original', () => void original(reading.id, 'open')),
    button('Locate passage', () => void original(reading.id, 'locate')),
    button('Ask about passage', () => { editTarget(reading); input.focus(); }),
    button('Remove', () => void remove(reading.id)),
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
  scope.textContent = reading ? reading.title || new URL(reading.url).hostname : 'Current page';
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
  status.textContent = 'Finding evidence…';
  try {
    const response = await read('question', {id: target?.id, question: input.value.trim()});
    if (version !== questionVersion) return;
    if (response.status !== 'evidence') {show(response.status); return;}
    goal = {id: response.id, question: response.question, excerpt: response.excerpt,
      locale: navigator.language.toLowerCase().startsWith('ko') ? 'ko' : 'en'};
    evidence.hidden = false;
    evidence.dataset.goal = response.id;
    evidence.dataset.source = response.readingId ?? '';
    const link = byId('evidence-original');
    link.onclick = () => {
      if (response.readingId) void original(response.readingId, 'open');
      else if (typeof response.sourceUrl === 'string') void chrome.tabs.create({url: response.sourceUrl}).catch(() => show('failed'));
    };
    byId('evidence-title').textContent = response.title || 'Reading reference';
    matches.replaceChildren(...response.matches.map((text: string) => {
      const quote = document.createElement('blockquote');
      quote.textContent = text;
      return quote;
    }));
    status.textContent = response.matches.length ? 'Matching reading evidence' : 'No exact reading match.';
    byId('companion-input').hidden = !MEMOED_COMPANION_URL;
    if (MEMOED_COMPANION_URL) byId('companion-excerpt').textContent = response.excerpt;
    run.hidden = !MEMOED_COMPANION_URL;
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
  if (!goal || attempted || active) return;
  attempted = true;
  run.hidden = true;
  cloudConsent.hidden = true;
  stop.hidden = false;
  answer.textContent = 'Waiting for you to continue in the companion…';
  try {
    active = openCompanion({...goal, deadline: Date.now() + 90_000}, result => {
      stop.hidden = true;
      active = null;
      settle('local', result);
      if (result.status === 'answered') answer.textContent = result.lines.join('\n');
      else if (result.status === 'cancelled') answer.textContent = 'Question stopped.';
      else if (result.reason === 'companion_closed') answer.textContent = 'Companion closed. Your reading evidence is still here.';
      else if (result.reason === 'timed_out') answer.textContent = 'Companion did not finish in time.';
      else if (result.reason === 'language') answer.textContent = 'On-device answering is unavailable for this language.';
      else if (result.reason === 'readiness') answer.textContent = 'Chrome’s on-device model is still unavailable.';
      else answer.textContent = 'On-device answer unavailable. Your reading evidence is still here.';
    });
  } catch {
    stop.hidden = true;
    settle('local', {status: 'failed', reason: 'open_failed'});
    answer.textContent = 'Chrome could not open the companion. Your reading evidence is still here.';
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
  answer.textContent = 'Nothing was sent to the cloud. Your reading evidence is still here.';
};
cloudContinue.onclick = () => {
  if (!goal || cloudAttempted || active || !cloudAgree.checked) return;
  cloudAttempted = true;
  cloudConsent.hidden = true;
  cloud.hidden = true;
  stop.hidden = false;
  answer.textContent = 'Review and send the question on the cloud page…';
  try {
    active = openCompanion({...goal, deadline: Date.now() + 90_000}, result => {
      stop.hidden = true;
      active = null;
      settle('cloud', result);
      if (result.status === 'answered') answer.textContent = result.lines.join('\n');
      else if (result.reason === 'consent_withdrawn') answer.textContent = 'Cloud consent withdrawn. Your reading evidence is still here.';
      else if (result.status === 'cancelled') answer.textContent = 'Question stopped.';
      else if (result.reason === 'companion_closed') answer.textContent = 'Cloud page closed. Your reading evidence is still here.';
      else if (result.reason === 'timed_out') answer.textContent = 'The cloud page did not finish in time.';
      else if (result.reason === 'authority_denied') answer.textContent = 'Memoed did not permit this cloud question. Your reading evidence is still here.';
      else answer.textContent = 'Cloud answer unavailable. Your reading evidence is still here.';
    }, 'cloud');
  } catch {
    stop.hidden = true;
    settle('cloud', {status: 'failed', reason: 'open_failed'});
    answer.textContent = 'Chrome could not open the cloud page. Your reading evidence is still here.';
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
