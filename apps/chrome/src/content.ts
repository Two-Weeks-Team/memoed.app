import {CONTEXT_LENGTH, locateQuote, pageUrl} from './anchor.ts';
import type {QuoteAnchor} from './anchor.ts';
import {normalizeChromeGoalText} from '../../companion/src/chrome-goal-channel.ts';

const BLOCK = 'p,li,blockquote,pre,h1,h2,h3,h4,td,figcaption';
const EXCLUDED = 'form,input,textarea,button,select,script,style,noscript,iframe,[contenteditable],[hidden],[aria-hidden="true"]';
const MAX_QUOTE = 2048;
const MAX_PAGE = 3500;
const encoder = new TextEncoder();

function usable(element: Element) {
  return !element.closest(EXCLUDED)
    && !element.querySelector(EXCLUDED)
    && element.checkVisibility({visibilityProperty: true, opacityProperty: true})
    && [...element.querySelectorAll('*')].every(child =>
      child.checkVisibility({visibilityProperty: true, opacityProperty: true, contentVisibilityAuto: false})
      || getComputedStyle(child).display === 'contents');
}

function blocks() {
  const root = document.querySelector('article') ?? document.querySelector('main') ?? document.body;
  if (!root) return [];
  const items = [...root.querySelectorAll(BLOCK)]
    .filter(el => !el.querySelector(BLOCK) && usable(el))
    .slice(0, 2000);
  return items.length ? items : [...root.children].filter(usable).slice(0, 200);
}

function selection(): QuoteAnchor | null {
  const current = getSelection();
  if (!current || current.isCollapsed || current.rangeCount !== 1) return null;
  const range = current.getRangeAt(0);
  const parent = range.commonAncestorContainer;
  const element = (parent instanceof Element ? parent : parent.parentElement)?.closest(BLOCK);
  if (!element || !blocks().includes(element)) return null;
  const quote = range.toString();
  if (!quote.trim() || encoder.encode(quote).length > MAX_QUOTE) return null;
  const before = document.createRange();
  before.selectNodeContents(element);
  before.setEnd(range.startContainer, range.startOffset);
  const after = document.createRange();
  after.selectNodeContents(element);
  after.setStart(range.endContainer, range.endOffset);
  return {quote, before: before.toString().slice(-CONTEXT_LENGTH), after: after.toString().slice(0, CONTEXT_LENGTH)};
}

function pageText() {
  let excerpt = '';
  for (const block of blocks()) {
    const text = normalizeChromeGoalText((block as HTMLElement).innerText ?? '').trim();
    if (!text) continue;
    const remaining = MAX_PAGE - excerpt.length;
    if (remaining <= 1) break;
    let portion = text.slice(0, remaining - (excerpt ? 1 : 0));
    if (/[\uD800-\uDBFF]$/.test(portion)) portion = portion.slice(0, -1);
    excerpt += excerpt ? '\n' + portion : portion;
  }
  return excerpt;
}

function highlight(anchor: QuoteAnchor) {
  const candidates = blocks();
  CSS.highlights.delete('memoed-original');
  const hit = locateQuote(candidates.map(el => el.textContent ?? ''), anchor);
  if (hit.status !== 'found') return hit.status;
  const element = candidates[hit.block];
  const nodes = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let start = false;
  let offset = hit.offset;
  let end = offset + anchor.quote.length;
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!start && offset < length) {
      range.setStart(node, offset);
      start = true;
    }
    if (start && end <= length) {
      range.setEnd(node, end);
      CSS.highlights.set('memoed-original', new Highlight(range));
      element.scrollIntoView({block: 'center'});
      return 'found';
    }
    offset -= length;
    end -= length;
  }
  return 'missing';
}

// This isolated-world entry is injected only in the main frame after a user command.
const installed = globalThis as typeof globalThis & {memoedContentInstalled?: boolean};
if (!installed.memoedContentInstalled) {
  installed.memoedContentInstalled = true;
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id || typeof message?.type !== 'string') return;
    const url = pageUrl(location.href);
    if (!url || url !== message.url) { reply({status: 'changed'}); return; }
    switch (message.type) {
      case 'memoed-selection':
        reply({status: 'ok', anchor: selection(), title: document.title.slice(0, 256)});
        break;
      case 'memoed-page':
        reply({status: 'ok', excerpt: pageText(), title: document.title.slice(0, 256)});
        break;
      case 'memoed-locate':
        reply({status: highlight(message.anchor)});
        break;
    }
  });
}
