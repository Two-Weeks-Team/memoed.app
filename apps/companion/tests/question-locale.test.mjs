import assert from 'node:assert/strict';
import {test} from 'node:test';
import {questionLocale, uiLanguage, localizeTree, uiText} from '../src/question-locale.ts';

test('the question text, not the Chrome UI language, decides the run locale', () => {
  assert.equal(questionLocale('What does the parking sign allow after 6 pm?'), 'en');
  assert.equal(questionLocale('주차 표지판은 오후 6시 이후 무엇을 허용하나요?'), 'ko');
  // Mixed text with any Hangul is a Korean question; Latin names inside it do not change that.
  assert.equal(questionLocale('Memoed 메모에서 Route 9 표지판 내용은?'), 'ko');
  // Jamo and compatibility jamo count as Hangul.
  assert.equal(questionLocale('ㅇㅋ 무슨 뜻?'), 'ko');
  // Digits and punctuation alone stay English (the on-device default).
  assert.equal(questionLocale('2026-11-28 14:00?'), 'en');
});

test('the UI language follows Chrome: Korean for any ko tag, English otherwise', () => {
  assert.equal(uiLanguage('ko'), 'ko');
  assert.equal(uiLanguage('ko-KR'), 'ko');
  assert.equal(uiLanguage('KO-kr'), 'ko');
  assert.equal(uiLanguage('en-US'), 'en');
  assert.equal(uiLanguage('ja'), 'en');
  assert.equal(uiLanguage(undefined), 'en');
});

test('every UI string has both an English and a Korean text', () => {
  for (const [key, value] of Object.entries(uiText)) {
    assert.ok(typeof value.en === 'string' && value.en.length > 0, key + ' en');
    assert.ok(typeof value.ko === 'string' && /[가-힣]/u.test(value.ko), key + ' ko');
  }
});

test('localizeTree replaces only the text of data-i18n elements and leaves unknown keys alone', () => {
  const nodes = [{dataset: {i18n: 'cloudHeading'}, textContent: 'x'}, {dataset: {i18n: 'nope'}, textContent: 'keep'}];
  const root = {querySelectorAll: selector => { assert.equal(selector, '[data-i18n]'); return nodes; }};
  localizeTree(root, 'ko');
  assert.equal(nodes[0].textContent, uiText.cloudHeading.ko);
  assert.equal(nodes[1].textContent, 'keep');
});

test('every data-i18n key in the side panel and cloud page has a UI string (no silent English fallback)', async () => {
  const {readFile} = await import('node:fs/promises');
  for (const page of ['../../chrome/src/sidepanel.html', '../cloud.html']) {
    const html = await readFile(new URL(page, import.meta.url), 'utf8');
    const keys = [...html.matchAll(/data-i18n="([^"]+)"/gu)].map(match => match[1]);
    assert.ok(keys.length > 5, page);
    for (const key of keys) assert.ok(Object.hasOwn(uiText, key), page + ' ' + key);
  }
});
