import assert from 'node:assert/strict';
import test from 'node:test';
import { runDemoQuestion } from '../src/demo/ai-question.js';

const answered = { status: 'answered', lines: ['Try the south end.'] };
const source = { id: 'dawn', role: 'syntheticNote', text: 'The north end was packed. Try the south end.' };

function trial() {
  let valid = true;
  let current = source.text;
  let resolve;
  const screen = [];
  const controller = new AbortController();
  const lease = {
    hardEndsAt: Date.now() + 10_000,
    canMutate: () => valid,
    confirm: async () => valid,
  };
  const result = runDemoQuestion({
    lease, source, question: 'Where should I go?', signal: controller.signal,
    isCurrent: () => current === source.text,
    run: (goal, signal, role) => {
      assert.equal(goal.excerpt, source.text);
      assert.equal(goal.question, 'Where should I go?');
      assert.equal(goal.deadline, lease.hardEndsAt);
      assert.equal(signal, controller.signal);
      assert.equal(role, source.role);
      return new Promise((done) => { resolve = done; });
    },
  }).then((value) => { if (value) screen.push(value); });
  return { result, screen, finish: () => resolve(answered),
    expire: () => { valid = false; controller.abort(); },
    correct: () => { current = 'Try the stairs instead.'; } };
}

test('the checked answer points to the exact selected original while its lease is valid', async () => {
  const active = trial();
  active.finish();
  await active.result;
  assert.deepEqual(active.screen, [{ ...answered, sourceId: source.id }]);
});

test('an answer that settles after the lease ends cannot appear in a later visitor view', async () => {
  const old = trial();
  old.expire();
  const next = trial();
  old.finish();
  next.finish();
  await Promise.all([old.result, next.result]);
  assert.deepEqual(old.screen, []);
  assert.equal(next.screen.length, 1);
});

test('a correction invalidates an in-flight answer without replacing the original', async () => {
  const active = trial();
  active.correct();
  active.finish();
  await active.result;
  assert.deepEqual(active.screen, [{ status: 'source_changed' }]);
  assert.equal(source.text, 'The north end was packed. Try the south end.');
});
