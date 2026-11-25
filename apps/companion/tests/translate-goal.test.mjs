import assert from 'node:assert/strict';
import {test} from 'node:test';
import {MACHINE_TRANSLATION, koreanSentenceSpans, koreanSentences, prepareKoreanGoal, restoreKoreanLines} from '../src/translate-goal.ts';

const passage = '북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다. 3번 계단으로 올라가세요.\n남쪽 카페 \'물결\'은 화요일에 문을 열지 않습니다.';
// The real on-device pack turned "3번 계단" into "stairs 3 times" and renamed '물결': the fake keeps such errors.
const koEn = new Map([
  ['북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다.', 'Parking of the North Wharf is not allowed before 6am.'],
  ['3번 계단으로 올라가세요.', 'Go up stairs 3 times.'],
  ['남쪽 카페 \'물결\'은 화요일에 문을 열지 않습니다.', 'The South Cafe \'Wave\' is not open on Tuesday.'],
  ['북쪽 부두 주차장은 언제부터 주차할 수 있나요?', 'When can the North Wharf parking lot be parked?'],
  ['아니요.', 'No.'],
  ['가격은 3.5달러입니다.', 'The price is 3.5 dollars.'],
  ['example.com에서 확인하세요.', 'Check at example.com.'],
]);
function factory({availability = 'available', calls = [], fail = null} = {}) {
  return {
    calls,
    async availability({sourceLanguage, targetLanguage}) { calls.push(['availability', sourceLanguage, targetLanguage]); return availability; },
    async create({sourceLanguage, targetLanguage}) {
      calls.push(['create', sourceLanguage, targetLanguage]);
      return {
        destroy() { calls.push(['destroy', sourceLanguage]); },
        async translate(text) {
          calls.push(['translate', sourceLanguage, text]);
          if (fail) throw fail;
          if (sourceLanguage === 'ko') { if (!koEn.has(text)) throw new Error('unexpected ' + text); return koEn.get(text); }
          return '[ko]' + text;
        },
      };
    },
  };
}
const goalOf = (excerpt, question = '북쪽 부두 주차장은 언제부터 주차할 수 있나요?') =>
  ({id: 'g1', deadline: Date.now() + 60_000, question, excerpt, locale: 'ko'});
const label = 'Reference with no confirmed visit';

test('sentences split at a terminal mark before a space or the end, or a line break; never inside 3.5 or example.com', () => {
  assert.deepEqual(koreanSentences(passage), ['북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다.', '3번 계단으로 올라가세요.',
    '남쪽 카페 \'물결\'은 화요일에 문을 열지 않습니다.']);
  assert.deepEqual(koreanSentences('가격은 3.5달러입니다. example.com에서 확인하세요.'), ['가격은 3.5달러입니다.', 'example.com에서 확인하세요.']);
  assert.deepEqual(koreanSentences('끝맺음 없는 문장'), ['끝맺음 없는 문장']);
  const text = '  첫 문장.  둘째 문장?';
  for (const span of koreanSentenceSpans(text)) assert.equal(text.slice(span.start, span.end), span.ko);
});

test('a Korean Goal becomes an English analysis Goal; sentences without Hangul are not translated', async () => {
  const calls = [];
  const prepared = await prepareKoreanGoal(goalOf(passage + '\nOpen daily.'), factory({calls}));
  assert.equal(prepared.status, 'ready');
  assert.equal(prepared.goal.locale, 'en');
  assert.equal(prepared.goal.question, 'When can the North Wharf parking lot be parked?');
  assert.equal(prepared.goal.excerpt, 'Parking of the North Wharf is not allowed before 6am. Go up stairs 3 times. '
    + 'The South Cafe \'Wave\' is not open on Tuesday. Open daily.');
  assert.ok(!calls.some(call => call[0] === 'translate' && call[2] === 'Open daily.'), 'English sentence went through ko->en');
  assert.ok(calls.some(call => call[0] === 'destroy' && call[1] === 'ko'), 'forward translator kept');
});

test('a line tiled by whole sentences from the start shows the original Korean text, cut by offset', async () => {
  const prepared = await prepareKoreanGoal(goalOf(passage), factory());
  assert.deepEqual(await restoreKoreanLines([label + ': Parking of the North Wharf is not allowed before 6am.  Go up stairs 3 times.'], prepared),
    ['방문 미확인 참고 자료: 북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다. 3번 계단으로 올라가세요.']);
  // Decimal points and domains stay whole; a sentence Core would mask is never restored verbatim.
  const price = await prepareKoreanGoal(goalOf('가격은 3.5달러입니다. example.com에서 확인하세요.'), factory());
  assert.deepEqual(await restoreKoreanLines([label + ': The price is 3.5 dollars.'], price), ['방문 미확인 참고 자료: 가격은 3.5달러입니다.']);
  assert.deepEqual(await restoreKoreanLines([label + ': The price is 3.5 dollars. Check at example.com.'], price),
    ['방문 미확인 참고 자료: ' + MACHINE_TRANSLATION + ' [ko]The price is 3.5 dollars. Check at example.com.']);
});

test('no substring false positive: a short translation inside a longer excerpt is not an original sentence', async () => {
  const prepared = await prepareKoreanGoal(goalOf('아니요. ' + passage), factory());
  // "No." would be inside "North" / "not": the excerpt does not start with it, so nothing is restored.
  assert.deepEqual(await restoreKoreanLines([label + ': Parking of the North Wharf is not allowed before 6am.'], prepared),
    ['방문 미확인 참고 자료: ' + MACHINE_TRANSLATION + ' [ko]Parking of the North Wharf is not allowed before 6am.']);
  // A truncated sentence (Core's 96-character excerpt) is machine translation, not a whole original.
  const plain = await prepareKoreanGoal(goalOf(passage), factory());
  assert.deepEqual(await restoreKoreanLines([label + ': Parking of the North Wharf is not allowed before 6am. Go up st…'], plain),
    ['방문 미확인 참고 자료: ' + MACHINE_TRANSLATION + ' [ko]Parking of the North Wharf is not allowed before 6am. Go up st…']);
  // A label alone stays the Korean label; an unlabeled line is machine translation.
  assert.deepEqual(await restoreKoreanLines([label, 'No label here.'], plain), ['방문 미확인 참고 자료', MACHINE_TRANSLATION + ' [ko]No label here.']);
});

test('packs that are not available, or a failing translator, defer the run without leaving translators open', async () => {
  for (const availability of ['unavailable', 'downloadable', 'downloading']) {
    const calls = [];
    assert.deepEqual(await prepareKoreanGoal(goalOf(passage), factory({availability, calls}), {allowDownload: false}),
      {status: 'deferred', reason: 'translation_unavailable'});
    assert.ok(!calls.some(call => call[0] === 'create'), availability);
  }
  assert.equal((await prepareKoreanGoal(goalOf(passage), factory({availability: 'downloadable'}), {allowDownload: true})).status, 'ready');
  assert.equal((await prepareKoreanGoal(goalOf(passage), factory({availability: 'unavailable'}))).status, 'deferred');
  assert.deepEqual(await prepareKoreanGoal(goalOf(passage), undefined), {status: 'deferred', reason: 'translation_unavailable'});
  const calls = [];
  assert.deepEqual(await prepareKoreanGoal(goalOf(passage), factory({calls, fail: new Error('model crashed')})),
    {status: 'deferred', reason: 'translation_unavailable'});
  assert.deepEqual(calls.filter(call => call[0] === 'destroy').map(call => call[1]).sort(), ['en', 'ko']);
  const abort = Object.assign(new Error('stop'), {name: 'AbortError'});
  await assert.rejects(prepareKoreanGoal(goalOf(passage), factory({fail: abort})), {name: 'AbortError'});
});
