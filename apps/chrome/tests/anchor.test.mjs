import assert from 'node:assert/strict';
import {test} from 'node:test';

const anchor = await import('../src/anchor.ts').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  return {};
});
test('a saved context distinguishes repeated phrases and refuses the wrong surviving copy', () => {
  assert.equal(typeof anchor.locateQuote, 'function', 'the product must locate an explicit passage');
  const reading = {quote: 'Check wind.', before: 'North ', after: ' Pier'};
  assert.deepEqual(anchor.locateQuote(['South Check wind. Cafe', 'North Check wind. Pier'], reading),
    {status: 'found', block: 1, offset: 6});
  assert.deepEqual(anchor.locateQuote(['South Check wind. Cafe'], reading), {status: 'missing'});
  assert.deepEqual(anchor.locateQuote(['North Check wind. Pier','North Check wind. Pier'], reading), {status: 'ambiguous'});
});
test('source links accept HTTP(S) and omit embedded credentials and text fragments', () => {
  assert.equal(typeof anchor.pageUrl, 'function', 'the product must validate source navigation');
  assert.equal(anchor.pageUrl('https://example.test/read?q=1#pier:~:text=quote'), 'https://example.test/read?q=1#pier');
  assert.equal(anchor.pageUrl('javascript:alert(1)'), null);
  assert.equal(anchor.pageUrl('https://user:pass@example.test/'), null);
});
