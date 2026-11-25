/** Korean questions on the on-device route (Chrome Translator + Nano). Chrome's
 * Prompt API takes no Korean, so the reading and the question are translated
 * on the device into English analysis text, sentence by sentence (sentences
 * without Hangul are kept as they are). Core then runs its English route and
 * publishes lines whose body is a display excerpt from the start of that
 * analysis text. The excerpt is tiled, in order, by whole translated sentences;
 * when it is, the line shows the reading's own Korean text for exactly those
 * sentences, cut from the original by offset (numbers, names and negation are
 * never re-translated). Anything else (a truncated sentence, Core's masking, a
 * sentence with a link, address or number to mask) is translated back and
 * marked as machine translation. Translation runs in Chrome; the Companion page
 * itself keeps connect-src 'none'. */
import type {ChromeGoal} from './chrome-goal-channel.ts';

export type TranslatorLike = {translate(text: string, options?: {signal?: AbortSignal}): Promise<string>; destroy?(): void};
export type TranslatorFactory = {
  availability(options: {sourceLanguage: string; targetLanguage: string}): Promise<string>;
  create(options: {sourceLanguage: string; targetLanguage: string; signal?: AbortSignal}): Promise<TranslatorLike>;
};
type Sentence = {ko: string; start: number; end: number};
type Pair = Sentence & {en: string};
export type ReadyKoreanGoal = {status: 'ready'; goal: ChromeGoal; source: string; pairs: Pair[]; back: TranslatorLike};
export type PreparedKoreanGoal = ReadyKoreanGoal | {status: 'deferred'; reason: 'translation_unavailable'};

// Card labels (Core runtime/explain.rs card_prefix), English to Korean.
const LABELS: [string, string][] = [
  ['Plan (completion unconfirmed)', '준비 계획 (완료 미확인)'],
  ['Reference (visit confirmed separately)', '참고 자료 (방문은 별도 사용자 확인)'],
  ['User-confirmed visit record', '사용자가 확인한 방문 기록'],
  ['Own record (visit unconfirmed)', '본인 기록 (방문 미확인)'],
  ['Reference with no confirmed visit', '방문 미확인 참고 자료'],
];
export const MACHINE_TRANSLATION = '[기계 번역 · 원문 확인 필요]';
const HANGUL = /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-힯ힰ-퟿]/u;
// Text Core would mask in a display excerpt (links, addresses, numbers): never restored verbatim.
const MASKABLE = /[a-z][a-z0-9+.-]*:\/\/|www\.|[^\s@]+@[^\s@]+\.[a-z]{2,}|\d{2,4}[-.\s)]\s?\d{3,4}[-.\s]?\d{4}|\b0\d{8,10}\b|\b[\w-]{1,63}\.(?:com|net|org|io|app|dev|kr|co)\b|(?:^|\s)(?:~|\.{1,2})\/|[a-z]:\\|\beyJ[\w-]{8,}|\bAIza[\w-]{8,}|\bgh[pous]_[\w]{8,}|`|<\/?[a-z]/iu;
// A sentence this long is never restored verbatim (bounds the checks above and Core's 96-character excerpt).
const RESTORE_MAX = 300;

/** Sentences of a Korean text with their offsets. A sentence ends at . ? ! (or their full-width
 * forms) followed by whitespace or the end, or at a line break; a dot inside 3.5 or example.com does not. */
export function koreanSentenceSpans(text: string): Sentence[] {
  const out: Sentence[] = [];
  // A closing quote or bracket may follow the mark ("…입니다." 다음).
  const boundary = /[.?!。？！]+["'”’)\]]*(?=\s|$)|\n/gu;
  let from = 0;
  const push = (start: number, end: number) => {
    const raw = text.slice(start, end);
    const lead = raw.length - raw.trimStart().length;
    const ko = raw.trim();
    if (ko) out.push({ko, start: start + lead, end: start + lead + ko.length});
  };
  for (const match of text.matchAll(boundary)) {
    const end = match[0] === '\n' ? match.index! : match.index! + match[0].length;
    push(from, end);
    from = match.index! + match[0].length;
  }
  push(from, text.length);
  return out;
}
export const koreanSentences = (text: string) => koreanSentenceSpans(text).map(sentence => sentence.ko);

const collapse = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();

async function ready(factory: TranslatorFactory, sourceLanguage: string, targetLanguage: string, allowDownload: boolean) {
  const state = await factory.availability({sourceLanguage, targetLanguage});
  return state === 'available' || (allowDownload && (state === 'downloadable' || state === 'downloading'));
}
const aborted = (error: unknown, signal?: AbortSignal) => signal?.aborted || (error as {name?: string})?.name === 'AbortError';

export async function prepareKoreanGoal(goal: ChromeGoal, factory: TranslatorFactory | undefined,
  {allowDownload = true, signal}: {allowDownload?: boolean; signal?: AbortSignal} = {}): Promise<PreparedKoreanGoal> {
  const unavailable = {status: 'deferred', reason: 'translation_unavailable'} as const;
  if (!factory) return unavailable;
  if (!await ready(factory, 'ko', 'en', allowDownload) || !await ready(factory, 'en', 'ko', allowDownload)) return unavailable;
  const made = await Promise.allSettled([factory.create({sourceLanguage: 'ko', targetLanguage: 'en', signal}),
    factory.create({sourceLanguage: 'en', targetLanguage: 'ko', signal})]);
  if (made.some(result => result.status === 'rejected')) {
    for (const result of made) if (result.status === 'fulfilled') result.value.destroy?.();
    return unavailable;
  }
  const [forward, back] = made.map(result => (result as PromiseFulfilledResult<TranslatorLike>).value);
  const translate = async (text: string) => HANGUL.test(text) ? (await forward.translate(text, {signal})).trim() : text;
  try {
    const pairs: Pair[] = [];
    for (const sentence of koreanSentenceSpans(goal.excerpt)) pairs.push({...sentence, en: await translate(sentence.ko)});
    const question = await translate(goal.question.trim());
    if (!question || !pairs.length || pairs.some(pair => !pair.en)) { back.destroy?.(); return unavailable; }
    return {status: 'ready', source: goal.excerpt, pairs, back,
      goal: {...goal, locale: 'en', question, excerpt: pairs.map(pair => pair.en).join(' ')}};
  } catch (error) {
    back.destroy?.();
    if (aborted(error, signal)) throw error;
    return unavailable;
  } finally { forward.destroy?.(); }
}

/** The original Korean text for an excerpt of the analysis text, or null when the excerpt is not
 * whole translated sentences from the start (truncated, masked or not ours). */
function originalFor(excerpt: string, prepared: ReadyKoreanGoal): string | null {
  let rest = collapse(excerpt);
  let last = -1;
  for (const [index, pair] of prepared.pairs.entries()) {
    if (!rest) break;
    const en = collapse(pair.en);
    if (!en || !rest.startsWith(en) || (rest.length > en.length && rest[en.length] !== ' ')) return null;
    if (pair.ko.length > RESTORE_MAX || MASKABLE.test(pair.ko)) return null;
    rest = rest.slice(en.length).trimStart();
    last = index;
  }
  if (rest || last < 0) return null;
  return prepared.source.slice(prepared.pairs[0].start, prepared.pairs[last].end);
}

/** Core's published lines (English analysis excerpts) back to the reading's own Korean text. */
export async function restoreKoreanLines(lines: string[], prepared: ReadyKoreanGoal, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  for (const line of lines) {
    const label = LABELS.find(([en]) => line === en || line.startsWith(en + ':'));
    const body = label ? line.slice(label[0].length).replace(/^:/u, '').trim() : line.trim();
    let korean = body ? originalFor(body, prepared) : '';
    if (korean === null) {
      let translated = '';
      try { translated = (await prepared.back.translate(body, {signal})).trim(); } catch (error) { if (aborted(error, signal)) throw error; }
      if (!translated) continue;
      korean = MACHINE_TRANSLATION + ' ' + translated;
    }
    if (!label) out.push(korean);
    else if (korean) out.push(label[1] + ': ' + korean);
    else out.push(label[1]);
  }
  return out;
}
