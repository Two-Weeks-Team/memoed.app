import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comparisonKey, recordComparison, normalizeQuestion } from '../src/workspace/judge-comparison.js';

test('comparison binds normalized question and the exact Chrome reading and bytes', async () => {
  const source = { chromeReadingId: crypto.randomUUID(), originalSha256: 'a'.repeat(64) };
  const key = await comparisonKey(source, '  What   did it say? ');
  assert.equal(normalizeQuestion('  What   did it say? '), 'What did it say?');
  assert.equal(await comparisonKey(source, 'What did it say?'), key);
  assert.notEqual(await comparisonKey(source, 'What did it mention?'), key);
  assert.notEqual(await comparisonKey({ ...source, originalSha256: 'b'.repeat(64) }, 'What did it say?'), key);
  assert.notEqual(await comparisonKey({ ...source, chromeReadingId: crypto.randomUUID() }, 'What did it say?'), key);
});

test('only observed SDK modes and actual generation locations fill the comparison', () => {
  const results = new Map();
  const local = { status: 'answered', requestedMode: 'only_on_device', selectedMode: 'only_on_device', inferenceSource: 'on_device', cloudMeasured: false };
  const hybrid = { status: 'answered', requestedMode: 'prefer_on_device', selectedMode: 'prefer_on_device', inferenceSource: 'on_device', cloudMeasured: true };
  const preselected = { ...hybrid, selectedMode: 'only_in_cloud', inferenceSource: 'in_cloud' };
  recordComparison(results, { ...local, cloudMeasured: true });
  recordComparison(results, { ...hybrid, inferenceSource: 'unknown' });
  assert.deepEqual([...results.keys()], []);
  recordComparison(results, preselected);
  assert.deepEqual([...results.keys()], ['cloud']);
  recordComparison(results, hybrid);
  recordComparison(results, local);
  assert.equal(results.size, 3);
  assert.equal(results.get('prefer'), hybrid);
  assert.equal(results.get('device'), local);
  const fallback = { ...hybrid, inferenceSource: 'in_cloud', fallbackObserved: true };
  recordComparison(results, fallback);
  assert.equal(results.get('prefer'), fallback);
  assert.equal(results.get('cloud'), fallback);
});
