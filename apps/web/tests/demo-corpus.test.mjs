import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assetRoot, validateCorpus } from '../scripts/collect-demo-corpus.mjs';
import { searchSources } from '../src/workspace/data.js';

const cc0 = 'https://creativecommons.org/publicdomain/zero/1.0/';
const hash = (value) => createHash('sha256').update(value).digest('hex');

function sample(run) {
  const root = mkdtempSync(join(tmpdir(), 'memoed-demo-corpus-'));
  try {
    const body = 'demo fixture';
    writeFileSync(join(root, 'a.jpg'), body);
    const source = {
      id: 'cma-1', accession: '2021.1', title: 'Harbor', kind: 'reference', origin: 'savedWeb',
      sourceRole: 'publicReference', isSample: true, originalPath: '/demo/originals/a.jpg',
      license: 'CC0-1.0', licenseUrl: cc0, sourceUrl: 'https://clevelandart.org/art/2021.1',
      sourceImageUrl: 'https://openaccess-cdn.clevelandart.org/2021.1/a.jpg',
      providerPolicy: 'https://www.clevelandart.org/open-access', acquiredAt: '2026-11-28T13:35:00Z',
      sha256: hash(body), bytes: body.length,
    };
    run({ version: 1, seedRevision: 'coastal-v1', sources: [source], initialPreparation: [] }, source, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('rejects the same external artwork bytes under another ID', () => sample((corpus, source, root) => {
  writeFileSync(join(root, 'b.jpg'), 'demo fixture');
  corpus.sources.push({ ...source, id: 'cma-2', accession: '2021.2', originalPath: '/demo/originals/b.jpg' });
  assert.throws(() => validateCorpus(corpus, root), /duplicate external original/i);
}));

test('rejects an external original without explicit CC0 evidence or its exact hash', () => sample((corpus, source, root) => {
  source.licenseUrl = 'https://www.clevelandart.org/';
  assert.throws(() => validateCorpus(corpus, root), /CC0 provenance/);
  source.licenseUrl = cc0;
  source.sha256 = '0'.repeat(64);
  assert.throws(() => validateCorpus(corpus, root), /hash mismatch/i);
}));

test('rejects traversals and categorizing a collected reference as personal media', () => sample((corpus, source, root) => {
  source.originalPath = '/demo/originals/../a.jpg';
  assert.throws(() => validateCorpus(corpus, root), /original path/i);
  source.originalPath = '/demo/originals/a.jpg';
  source.origin = 'ownCapture';
  assert.throws(() => validateCorpus(corpus, root), /public reference/i);
}));

test('validates the full seed and its distinct locally preserved originals', () => {
  const corpus = JSON.parse(readFileSync(join(assetRoot, 'corpus.json'), 'utf8'));
  const summary = validateCorpus(corpus, join(assetRoot, 'originals'));
  assert.ok(summary.external >= 100);
  assert.ok(summary.synthetic > 0);
  assert.ok(corpus.sources.length >= 150 && corpus.sources.length <= 200);
});

test('retrieves the planned sources in the same full corpus the demo loads', () => {
  const { sources } = JSON.parse(readFileSync(join(assetRoot, 'corpus.json'), 'utf8'));
  const cases = JSON.parse(readFileSync(new URL('./demo-search-cases.json', import.meta.url), 'utf8'));
  for (const scenario of cases) {
    const ids = searchSources({
      sources, corrections: {}, removedSourceIds: [],
      searchScope: scenario.scope, searchQuery: scenario.query,
    }).map(({ id }) => id);
    for (const expected of scenario.expected) assert.ok(ids.includes(expected), `${scenario.query}: missing ${expected}`);
    for (const forbidden of scenario.forbidden) assert.ok(!ids.includes(forbidden), `${scenario.query}: unexpected ${forbidden}`);
    if (!scenario.expected.length) assert.deepEqual(ids, [], scenario.query);
  }
});
