import {JUDGE_EXTENSION_RELEASE, JUDGE_READING, JUDGE_READING_SAVED, JUDGE_STATUS, judgeUuid} from '../../web/src/workspace/chrome-setup.js';
import {pageUrl} from './anchor.ts';
import {findEvidence, getReading, listReadings, removeReading, saveReading} from './library.ts';
import type {QuoteAnchor} from './anchor.ts';

const SAVE = 'memoed-save-reading';
const HIGHLIGHT = '::highlight(memoed-original) { background-color: #ffdb8a; color: #302013; }';
const encoder = new TextEncoder();

function tabPage(tab: chrome.tabs.Tab | undefined) {
  const url = pageUrl(tab?.url);
  if (tab?.id === undefined || !url) return null;
  return {id: tab.id, url};
}

async function interact(tab: {id: number; url: string}, message: Record<string, unknown>) {
  try {
    const [frame] = await chrome.scripting.executeScript({
      target: {tabId: tab.id}, files: ['content.js'], world: 'ISOLATED',
    });
    if (!frame?.documentId) return {status: 'permission'};
    return await chrome.tabs.sendMessage(tab.id, {...message, url: tab.url}, {documentId: frame.documentId});
  } catch {
    return {status: 'permission'};
  }
}

async function save(tab: ReturnType<typeof tabPage>, selectedText?: string) {
  if (!tab) return {status: 'permission'};
  const response = await interact(tab, {type: 'memoed-selection'});
  if (response.status !== 'ok') return {status: response.status};
  const anchor = response.anchor as QuoteAnchor | null;
  if (!anchor) return {status: 'no_selection'};
  if (selectedText && anchor.quote.replace(/\s+/g, ' ').trim() !== selectedText.replace(/\s+/g, ' ').trim()) {
    return {status: 'changed'};
  }
  const result = await saveReading({url: tab.url, title: response.title}, anchor);
  await locate(tab, anchor);
  if (result.status === 'saved') await announceLibraryChange();
  return result;
}

async function locate(tab: {id: number; url: string}, anchor: QuoteAnchor) {
  const outcome = await interact(tab, {type: 'memoed-locate', anchor});
  if (outcome.status === 'found') {
    await chrome.scripting.insertCSS({target: {tabId: tab.id}, css: HIGHLIGHT}).catch(() => {});
  }
  return {status: outcome.status};
}

async function openOriginal(id: string, tab: ReturnType<typeof tabPage>, locateOnly: boolean) {
  const reading = await getReading(id);
  if (!reading) return {status: 'reading_missing'};
  if (tab?.url === reading.url) return locate(tab, reading);
  if (locateOnly) return {status: 'wrong_page'};
  // Chrome exposes URL only for tabs with a current grant. Others can be reopened without access.
  const existing = (await chrome.tabs.query({})).find(candidate => candidate.id !== undefined && pageUrl(candidate.url) === reading.url);
  if (existing?.id !== undefined) {
    await chrome.windows.update(existing.windowId, {focused: true});
    await chrome.tabs.update(existing.id, {active: true});
    return locate({id: existing.id, url: reading.url}, reading);
  }
  await chrome.tabs.create({url: reading.url});
  return {status: 'opened'};
}

async function activeTab(windowId: number) {
  const [tab] = await chrome.tabs.query({active: true, windowId});
  return tabPage(tab);
}

function announceLibraryChange() {
  return chrome.storage.session.set({libraryVersion: crypto.randomUUID()}).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({id: SAVE, title: 'Save to Memoed', contexts: ['selection'],
    documentUrlPatterns: ['http://*/*', 'https://*/*']}, () => { void chrome.runtime.lastError; });
});
chrome.action.onClicked.addListener(tab => {
  if (tab.id !== undefined) void chrome.sidePanel.open({tabId: tab.id}).catch(() => {});
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== SAVE || tab?.id === undefined) return;
  void chrome.sidePanel.open({tabId: tab.id}).catch(() => {});
  const view = tabPage(tab);
  const saved = info.frameId || !view || pageUrl(info.pageUrl) !== view.url
    ? Promise.resolve({status: 'permission'}) : save(view, info.selectionText);
  void saved.catch(() => ({status: 'failed'})).then(({status}) =>
    chrome.storage.session.set({['clipStatus:' + tab.windowId]: status})).catch(() => {});
});

async function handle(message: Record<string, any>) {
  if (message.type === 'list') return {status: 'ok', readings: await listReadings()};
  if (message.type === 'remove' && typeof message.id === 'string') {
    await removeReading(message.id);
    await announceLibraryChange();
    return {status: 'removed'};
  }
  if (message.type === 'open_workspace' && MEMOED_JUDGE_WORKSPACE_ORIGIN && typeof message.id === 'string' && judgeUuid.test(message.id)) {
    return openInWorkspace(message.id);
  }
  if (!Number.isSafeInteger(message.windowId)) return {status: 'failed'};
  const tab = await activeTab(message.windowId);
  switch (message.type) {
    case 'save': return save(tab);
    case 'open':
    case 'locate':
      return typeof message.id === 'string'
        ? openOriginal(message.id, tab, message.type === 'locate')
        : {status: 'failed'};
    case 'question': {
      const question = message.question;
      if (typeof question !== 'string' || !question.trim() || encoder.encode(question).length > 1024) return {status: 'invalid_question'};
      const id = crypto.randomUUID();
      if (typeof message.id === 'string') {
        const reading = await getReading(message.id);
        if (!reading) return {status: 'reading_missing'};
        return {status: 'evidence', id, question, title: reading.title, excerpt: reading.quote,
          readingId: reading.id, matches: findEvidence(id, question, reading.quote)};
      }
      if (!tab) return {status: 'permission'};
      const page = await interact(tab, {type: 'memoed-page'});
      if (page.status !== 'ok') return {status: page.status};
      if (!page.excerpt) return {status: 'no_page_text'};
      return {status: 'evidence', id, question, title: page.title, excerpt: page.excerpt,
        sourceUrl: tab.url, matches: findEvidence(id, question, page.excerpt)};
    }
    default: return {status: 'failed'};
  }
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('sidepanel.html')) return;
  void handle(message).then(reply, () => reply({status: 'failed'}));
  return true;
});

const judgePages = new Set(['/workspace/', '/workspace/companion/local/', '/workspace/companion/cloud/']);
function judgeSender(sender: chrome.runtime.MessageSender) {
  if (!MEMOED_JUDGE_WORKSPACE_ORIGIN || sender.frameId !== 0 || sender.tab?.id === undefined || !sender.url
    || sender.origin !== MEMOED_JUDGE_WORKSPACE_ORIGIN) return null;
  const url = new URL(sender.url);
  return url.origin === MEMOED_JUDGE_WORKSPACE_ORIGIN && judgePages.has(url.pathname) ? url : null;
}

type ReadingTicket = {ticket: string; readingId: string; expiresAt: number};
const ticketStorageKey = (tabId: number) => 'judge-reading:' + tabId;

async function openInWorkspace(readingId: string) {
  if (!await getReading(readingId)) return {status: 'reading_missing'};
  const url = new URL('/workspace/?view=memories', MEMOED_JUDGE_WORKSPACE_ORIGIN!);
  const ticket = crypto.randomUUID();
  url.hash = 'chrome-reading=' + ticket;
  const tab = await chrome.tabs.create({url: 'about:blank'});
  if (tab.id === undefined) return {status: 'failed'};
  const key = ticketStorageKey(tab.id);
  try {
    await chrome.storage.session.set({[key]: {ticket, readingId, expiresAt: Date.now() + 5 * 60_000}});
    await chrome.tabs.update(tab.id, {url: url.href});
    return {status: 'workspace_opened'};
  } catch {
    await chrome.storage.session.remove(key).catch(() => {});
    await chrome.tabs.remove(tab.id).catch(() => {});
    return {status: 'failed'};
  }
}

async function handleReading(message: Record<string, unknown>, tabId: number) {
  const key = ticketStorageKey(tabId);
  const pending = (await chrome.storage.session.get(key))[key] as ReadingTicket | undefined;
  if (!pending) return null;
  if (Date.now() >= pending.expiresAt) {
    await chrome.storage.session.remove(key);
    return null;
  }
  if (pending.ticket !== message.ticket) return null;
  const reading = await getReading(pending.readingId);
  if (!reading || Date.now() >= pending.expiresAt || !/^[a-f0-9]{64}$/.test(reading.originalSha256)) return null;
  if (message.type === JUDGE_READING) {
    const {id: readingId, url, title, quote, before, after, recordedAtMs, originalSha256} = reading;
    return {readingId, url, title, quote, before, after, recordedAtMs, originalSha256};
  }
  if (message.readingId !== reading.id || message.originalSha256 !== reading.originalSha256) return null;
  await chrome.storage.session.remove(key);
  return {saved: true};
}

if (MEMOED_JUDGE_WORKSPACE_ORIGIN) {
  chrome.tabs.onRemoved.addListener(tabId => void chrome.storage.session.remove(ticketStorageKey(tabId)).catch(() => {}));
  chrome.runtime.onMessageExternal.addListener((message, sender, reply) => {
    const url = judgeSender(sender);
    if (!url) return;
    if (message?.type === JUDGE_STATUS && typeof message.nonce === 'string' && judgeUuid.test(message.nonce)) {
      reply({nonce: message.nonce, version: chrome.runtime.getManifest().version, release: JUDGE_EXTENSION_RELEASE});
      return;
    }
    if (url.pathname !== '/workspace/' || (message?.type !== JUDGE_READING && message?.type !== JUDGE_READING_SAVED)
      || typeof message.ticket !== 'string' || !judgeUuid.test(message.ticket)) return;
    void handleReading(message, sender.tab!.id!).then(reply, () => reply(null));
    return true;
  });
}
