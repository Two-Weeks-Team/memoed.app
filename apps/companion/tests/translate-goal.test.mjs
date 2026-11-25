import assert from 'node:assert/strict';
import {test} from 'node:test';
import {koreanSentences, prepareKoreanGoal, restoreKoreanLines} from '../src/translate-goal.ts';

const passage = '북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다. 3번 계단으로 올라가세요.\n남쪽 카페 \'물결\'은 화요일에 문을 열지 않습니다.';
// The real on-device pack turned "3번 계단" into "stairs 3 times" and renamed '물결': the fake keeps such errors.
const koEn = new Map([
  ['북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다.', 'Parking of the North Wharf is not allowed before 6am.'],
  ['3번 계단으로 올라가세요.', 'Go up stairs 3 times.'],
  ['남쪽 카페 \'물결\'은 화요일에 문을 열지 않습니다.', 'The South Cafe \'Wave\' is not open on Tuesday.'],
  ['북쪽 부두 주차장은 언제부터 주차할 수 있나요?', 'When can the North Wharf parking lot be parked?'],
]);
function factory({availability = 'available', calls = []} = {}) {
  return {
    calls,
    async availability({sourceLanguage, targetLanguage}) { calls.push(['availability', sourceLanguage, targetLanguage]); return availability; },
    async create({sourceLanguage, targetLanguage}) {
      calls.push(['create', sourceLanguage, targetLanguage]);
      return {async translate(text) {
        if (sourceLanguage === 'ko') { if (!koEn.has(text)) throw new Error('unexpected ' + text); return koEn.get(text); }
        return '[ko]' + text;
      }};
    },
  };
}
const goal = {id: 'g1', deadline: Date.now() + 60_000, question: '북쪽 부두 주차장은 언제부터 주차할 수 있나요?', excerpt: passage, locale: 'ko'};

test('Korean text splits into sentences and lines, keeping each sentence whole', () => {
  assert.deepEqual(koreanSentences(passage), ['북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다.', '3번 계단으로 올라가세요.',
    '남쪽 카페 \'물결\'은 화요일에 문을 열지 않습니다.']);
  assert.deepEqual(koreanSentences('끝맺음 없는 문장'), ['끝맺음 없는 문장']);
});

test('a Korean Goal becomes an English analysis Goal; the original sentences are kept for the answer', async () => {
  const prepared = await prepareKoreanGoal(goal, factory());
  assert.equal(prepared.status, 'ready');
  assert.deepEqual({...prepared.goal, deadline: 0}, {...goal, deadline: 0, locale: 'en',
    question: 'When can the North Wharf parking lot be parked?',
    excerpt: 'Parking of the North Wharf is not allowed before 6am. Go up stairs 3 times. The South Cafe \'Wave\' is not open on Tuesday.'});
  assert.equal(prepared.goal.id, goal.id);
  assert.equal(prepared.goal.deadline, goal.deadline);
  assert.equal(prepared.pairs.length, 3);
});

test('answer lines come back as the original Korean sentences with the Korean card label, never the translation', async () => {
  const prepared = await prepareKoreanGoal(goal, factory());
  const lines = await restoreKoreanLines(['Reference with no confirmed visit: Parking of the North Wharf is not allowed before 6am. Go up stairs 3 times.'],
    prepared);
  assert.deepEqual(lines, ['방문 미확인 참고 자료: 북쪽 부두 주차장은 오전 6시 전에는 주차할 수 없습니다. 3번 계단으로 올라가세요.']);
  // Whitespace or case differences from Core's excerpt still match.
  assert.deepEqual(await restoreKoreanLines(['Reference with no confirmed visit:  the south cafe \'wave\' is NOT open on Tuesday'], prepared),
    ['방문 미확인 참고 자료: 남쪽 카페 \'물결\'은 화요일에 문을 열지 않습니다.']);
});

test('a line with no original sentence is translated back and marked as machine translation', async () => {
  const prepared = await prepareKoreanGoal(goal, factory());
  assert.deepEqual(await restoreKoreanLines(['Reference with no confirmed visit: Something Core shortened…'], prepared),
    ['방문 미확인 참고 자료: [기계 번역 · 원문 확인 필요] [ko]Something Core shortened…']);
  assert.deepEqual(await restoreKoreanLines(['No label here.'], prepared), ['[기계 번역 · 원문 확인 필요] [ko]No label here.']);
});

test('packs that are not available make the run defer without creating or downloading anything', async () => {
  for (const availability of ['unavailable', 'downloadable', 'downloading']) {
    const calls = [];
    const prepared = await prepareKoreanGoal(goal, factory({availability, calls}), {allowDownload: false});
    assert.deepEqual(prepared, {status: 'deferred', reason: 'translation_unavailable'});
    assert.ok(!calls.some(call => call[0] === 'create'), availability);
  }
  // Inside the user's click a downloadable pack may be fetched by Chrome (on-device, no page network).
  const calls = [];
  assert.equal((await prepareKoreanGoal(goal, factory({availability: 'downloadable', calls}), {allowDownload: true})).status, 'ready');
  assert.equal((await prepareKoreanGoal(goal, factory({availability: 'unavailable'}), {allowDownload: true})).status, 'deferred');
  assert.deepEqual(await prepareKoreanGoal(goal, undefined), {status: 'deferred', reason: 'translation_unavailable'});
});
