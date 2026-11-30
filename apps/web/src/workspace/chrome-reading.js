import { askJudgeExtension, JUDGE_READING, JUDGE_READING_SAVED, judgeUuid } from './chrome-setup.js';

const ticketKey = 'memoed.judge.pending-reading.v1';
const digest = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();

export async function sha256Text(text) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function originalUrl(value) {
  const url = typeof value === 'string' && URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && url.href === value && url.href.length <= 4096 ? url : null;
}

export function isChromeReading(source) {
  return Boolean(source?.origin === 'savedWeb' && judgeUuid.test(source.chromeReadingId ?? '')
    && source.id === 'src-chrome-' + source.chromeReadingId && digest.test(source.originalSha256 ?? '')
    && originalUrl(source.url));
}

export function takeChromeReadingTicket() {
  const url = new URL(location.href);
  if (url.hash.startsWith('#chrome-reading=')) {
    const ticket = url.hash.slice('#chrome-reading='.length);
    url.hash = '';
    history.replaceState(history.state, '', url);
    if (!judgeUuid.test(ticket)) return null;
    try { sessionStorage.setItem(ticketKey, ticket); } catch { /* The current document can still import. */ }
    return ticket;
  }
  try {
    const retry = sessionStorage.getItem(ticketKey);
    return judgeUuid.test(retry ?? '') ? retry : null;
  } catch { return null; }
}

export async function getChromeReading(ticket) {
  const row = await askJudgeExtension({ type: JUDGE_READING, ticket });
  if (!row || !judgeUuid.test(row.readingId ?? '') || !digest.test(row.originalSha256 ?? '') || !originalUrl(row.url)
    || !Number.isSafeInteger(row.recordedAtMs) || row.recordedAtMs <= 0 || row.recordedAtMs > Date.now() + 60_000
    || typeof row.title !== 'string' || typeof row.quote !== 'string' || !row.quote.trim()
    || encoder.encode(row.quote).length > 2048 || typeof row.before !== 'string' || row.before.length > 48
    || typeof row.after !== 'string' || row.after.length > 48) return null;
  const { url, title, before, after, quote } = row;
  const hash = await sha256Text(JSON.stringify({ url, title, before, after }) + '\n' + quote);
  return hash === row.originalSha256 ? row : null;
}

export async function markChromeReadingSaved(ticket, { readingId, originalSha256 }) {
  const receipt = await askJudgeExtension({ type: JUDGE_READING_SAVED, ticket, readingId, originalSha256 });
  if (receipt?.saved !== true) return false;
  try { sessionStorage.removeItem(ticketKey); } catch { /* The extension ticket is already closed. */ }
  return true;
}
