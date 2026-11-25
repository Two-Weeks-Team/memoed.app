/** Korean questions on the on-device route (Chrome Translator + Nano). Chrome's
 * Prompt API takes no Korean, so the reading and the question are translated
 * on the device into English analysis text, sentence by sentence. Core then
 * runs its English route and publishes lines whose body is an excerpt of that
 * analysis text. Each excerpt sentence is mapped back to the original Korean
 * sentence it came from, so the answer shows the reading's own words (numbers,
 * names and negation are never re-translated). A line with no original
 * sentence is translated back and marked as machine translation. Translation
 * runs in Chrome; the Companion page itself keeps connect-src 'none'. */
import type {ChromeGoal} from './chrome-goal-channel.ts';

export type TranslatorLike = {translate(text: string, options?: {signal?: AbortSignal}): Promise<string>; destroy?(): void};
export type TranslatorFactory = {
  availability(options: {sourceLanguage: string; targetLanguage: string}): Promise<string>;
  create(options: {sourceLanguage: string; targetLanguage: string; signal?: AbortSignal}): Promise<TranslatorLike>;
};
type Pair = {ko: string; en: string};
export type PreparedKoreanGoal =
  | {status: 'ready'; goal: ChromeGoal; pairs: Pair[]; back: TranslatorLike}
  | {status: 'deferred'; reason: 'translation_unavailable'};

// Card labels (Core runtime/explain.rs card_prefix), English to Korean.
const LABELS: [string, string][] = [
  ['Plan (completion unconfirmed)', '준비 계획 (완료 미확인)'],
  ['Reference (visit confirmed separately)', '참고 자료 (방문은 별도 사용자 확인)'],
  ['User-confirmed visit record', '사용자가 확인한 방문 기록'],
  ['Own record (visit unconfirmed)', '본인 기록 (방문 미확인)'],
  ['Reference with no confirmed visit', '방문 미확인 참고 자료'],
];
export const MACHINE_TRANSLATION = '[기계 번역 · 원문 확인 필요]';

/** Sentences of a Korean text: ends at . ? ! (and their full-width forms) or a line break. */
export function koreanSentences(text: string): string[] {
  return (text.match(/[^.?!。？！\n]+(?:[.?!。？！]+|$|(?=\n))/gu) ?? []).map(part => part.trim()).filter(Boolean);
}

const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\s ]+/gu, ' ').replace(/[.?!。？！…\s]+$/u, '').trim();

async function ready(factory: TranslatorFactory, sourceLanguage: string, targetLanguage: string, allowDownload: boolean) {
  const state = await factory.availability({sourceLanguage, targetLanguage});
  return state === 'available' || (allowDownload && (state === 'downloadable' || state === 'downloading'));
}

export async function prepareKoreanGoal(goal: ChromeGoal, factory: TranslatorFactory | undefined,
  {allowDownload = true, signal}: {allowDownload?: boolean; signal?: AbortSignal} = {}): Promise<PreparedKoreanGoal> {
  const unavailable = {status: 'deferred', reason: 'translation_unavailable'} as const;
  if (!factory) return unavailable;
  if (!await ready(factory, 'ko', 'en', allowDownload) || !await ready(factory, 'en', 'ko', allowDownload)) return unavailable;
  let forward: TranslatorLike;
  let back: TranslatorLike;
  try {
    [forward, back] = await Promise.all([factory.create({sourceLanguage: 'ko', targetLanguage: 'en', signal}),
      factory.create({sourceLanguage: 'en', targetLanguage: 'ko', signal})]);
  } catch { return unavailable; }
  try {
    const pairs: Pair[] = [];
    for (const ko of koreanSentences(goal.excerpt)) pairs.push({ko, en: (await forward.translate(ko, {signal})).trim()});
    const question = (await forward.translate(goal.question.trim(), {signal})).trim();
    if (!question || !pairs.length || pairs.some(pair => !pair.en)) return unavailable;
    return {status: 'ready', pairs, back,
      goal: {...goal, locale: 'en', question, excerpt: pairs.map(pair => pair.en).join(' ')}};
  } finally { forward.destroy?.(); }
}

/** Core's published lines (English analysis excerpts) back to the reading's own Korean sentences. */
export async function restoreKoreanLines(lines: string[], prepared: Extract<PreparedKoreanGoal, {status: 'ready'}>,
  signal?: AbortSignal): Promise<string[]> {
  const out: string[] = [];
  for (const line of lines) {
    const label = LABELS.find(([en]) => line.startsWith(en + ':'));
    const body = label ? line.slice(label[0].length + 1).trim() : line.trim();
    const target = norm(body);
    const found = prepared.pairs.filter(pair => norm(pair.en) && target.includes(norm(pair.en)));
    const korean = found.length ? found.map(pair => pair.ko).join(' ')
      : MACHINE_TRANSLATION + ' ' + (await prepared.back.translate(body, {signal})).trim();
    out.push(label ? label[1] + ': ' + korean : korean);
  }
  return out;
}
