import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkJudgeExtension, readChromeSetup } from '../src/workspace/chrome-setup.js';

const chrome = (version, options = {}) => ({
  userAgentData: { brands: [{ brand: 'Google Chrome', version: String(version) }], mobile: false, ...options },
});

test('desktop Chrome version and the actual English model each determine readiness', async () => {
  for (const model of ['available', 'downloadable', 'downloading', 'unavailable']) {
    assert.deepEqual(await readChromeSetup(chrome(157), {
      availability: async options => {
        assert.deepEqual(options.expectedInputs, [{ type: 'text', languages: ['en'] }]);
        return model;
      },
    }), { browser: 'ready', model });
  }
  assert.deepEqual(await readChromeSetup(chrome(156)), { browser: 'needs-update', model: 'unknown' });
  for (const navigator of [chrome(157, { mobile: true }), chrome(158, { brands: [{ brand: 'Chromium', version: '158' }] }), {}]) {
    assert.deepEqual(await readChromeSetup(navigator), { browser: 'unsupported', model: 'unknown' });
  }
  assert.deepEqual(await readChromeSetup(chrome(157), { availability: async () => { throw Error('unavailable'); } }),
    { browser: 'ready', model: 'unknown' });
});

test('installation confirmation requires the release, version and fresh nonce from the fixed ID', async () => {
  const respond = patch => ({
    sendMessage(id, request, reply) {
      assert.equal(id, 'oapmbcnpgnghjcnlpmhjigfjfnhmdlgp');
      assert.equal(request.type, 'memoed.judge.status.v1');
      assert.match(request.nonce, /^[0-9a-f-]{36}$/);
      reply({ nonce: request.nonce, version: '0.1.1', release: 'memoed-judge-v1', ...patch });
    },
  });
  assert.equal(await checkJudgeExtension(respond({})), true);
  assert.equal(await checkJudgeExtension(respond({ version: '0.1.0' })), false);
  assert.equal(await checkJudgeExtension(respond({ nonce: 'different' })), false);
  assert.equal(await checkJudgeExtension(respond({ release: 'unknown' })), false);
  assert.equal(await checkJudgeExtension({ sendMessage() {} }, 10), false);
});
