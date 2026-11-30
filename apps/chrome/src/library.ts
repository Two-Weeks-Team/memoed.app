import loadWasm from '#memoed-wasm';
import {createMemoedCore} from '../../../adapters/web/memoed.mjs';
import {createMemoedSource} from '../../../adapters/web/runtime.mjs';
import {openProtectedStore, createSourceStorePorts} from '../../../adapters/web/store/protected-store.mjs';
import {SourceJournal} from '../../../adapters/web/store/source-journal.mjs';
import {pageUrl} from './anchor.ts';
import type {QuoteAnchor} from './anchor.ts';

export interface Article {url: string; title: string;}
export interface Reading extends Article, QuoteAnchor {id: string; recordedAtMs: number; originalSha256: string;}
const OWNER = 'chrome-local-reader';
const DATABASE = 'memoed-chrome-sources-v1';
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
type Store = Awaited<ReturnType<typeof openProtectedStore>>;
let storage: Promise<Store> | undefined;
let engine: ReturnType<typeof createMemoedCore> | undefined;

function store(): Promise<Store> {
  storage ??= (async () => {
    const opened = await openProtectedStore({database: DATABASE, ownerId: OWNER});
    try {
      // This profile has only local sources. No remote scopes or data are installed.
      await opened.recover({ownerId: OWNER, schemaVersion: 1, policyVersion: 1, confirmed: true, sequence: 0, tombstones: []});
      return opened;
    } catch (error) {
      opened.close();
      throw error;
    }
  })().catch(error => { storage = undefined; throw error; });
  return storage;
}
function coreResult<T>(operation: string, fields: Record<string, unknown>): T {
  engine ??= createMemoedCore(loadWasm());
  const response = engine({schemaVersion: 1, operation, ...fields});
  if (response.ok !== true) throw new Error(response.error?.code ?? 'CORE_FAILED');
  return response.result as T;
}

function webSource(id: string, text: string, recordedAtMs: number, range?: {startByte: number; endByte: number}) {
  const {content} = coreResult<{content: {originalSha256: string}}>('text_content', {sourceKind: 'web', contentRevision: 1,
    purpose: 'reference', text, ...(range && {range})});
  const bytes = encoder.encode(text);
  return {bytes, source: {
    schemaVersion: 1, id, ownerId: OWNER, kind: 'web', origin: 'unknown_import',
    isSample: false, status: 'active', uploadStatus: 'pending',
    rowRevision: 1, contentRevision: 1, sourceEpoch: 1,
    original: {sha256: content.originalSha256, bytes: bytes.length, availability: 'local', handle: id},
    content, correction: null, sourceDeclaredAt: null,
    firstObservedAtMs: recordedAtMs, recordedAtMs,
  }};
}

async function reading(db: Store, id: string): Promise<Reading | null> {
  const source = await db.source(id);
  if (!source || source.status !== 'active') return null;
  const text = decoder.decode(await db.original(id));
  const boundary = text.indexOf('\n');
  if (boundary < 0) throw new Error('INVALID_READING');
  const fields = JSON.parse(text.slice(0, boundary));
  const quote = text.slice(boundary + 1);
  if (pageUrl(fields.url) !== fields.url || typeof fields.title !== 'string'
    || typeof fields.before !== 'string' || typeof fields.after !== 'string' || source.content.body !== quote) {
    throw new Error('INVALID_READING');
  }
  return {id, recordedAtMs: source.recordedAtMs, title: fields.title, url: fields.url,
    before: fields.before, after: fields.after, quote, originalSha256: source.original.sha256};
}

async function list(db: Store) {
  const ids: string[] = (await db.projections()).map((row: {sourceId: string}) => row.sourceId);
  const readings = await Promise.all(ids.map(id => reading(db, id)));
  return readings.filter((row): row is Reading => row !== null).sort((a, b) => b.recordedAtMs - a.recordedAtMs);
}

export const listReadings = () => navigator.locks.request('memoed-chrome-library', async () => list(await store()));
export const getReading = (id: string) => navigator.locks.request('memoed-chrome-library', async () => reading(await store(), id));

async function mutate(db: Store, id: string, mutation: unknown, original?: Uint8Array) {
  const runId = crypto.randomUUID();
  const generation = await db.generation();
  const clock = () => Math.floor(performance.now());
  const clockDomain = 'chrome-' + runId;
  const ports = createSourceStorePorts({store: db, sourceId: id, generation, missingSourceEpoch: 1, clock,
    signal: undefined, original: async () => original});
  const runtime = createMemoedSource({core: createMemoedCore(loadWasm()), ports, clock, clockDomain,
    journal: new SourceJournal(db, runId, id, generation), onView: () => {}});
  const startedAtMs = clock();
  await runtime.start({runId, clockDomain, startedAtMs, stopAtMs: startedAtMs + 15_000, mutation}, undefined);
  const view = await runtime.run();
  if (view.phase !== 'complete') throw new Error('SOURCE_WRITE_INCOMPLETE');
}

export function saveReading(article: Article, anchor: QuoteAnchor) {
  return navigator.locks.request('memoed-chrome-library', async () => {
    const db = await store();
    const {quote, before, after} = anchor;
    const {url, title} = article;
    const prior = (await list(db)).find(row =>
      row.url === url && row.quote === quote && row.before === before && row.after === after);
    if (prior) return {status: 'already_saved', id: prior.id};
    const id = crypto.randomUUID();
    const header = JSON.stringify({url, title, before, after}) + '\n';
    const startByte = encoder.encode(header).length;
    const {source, bytes} = webSource(id, header + quote, Date.now(),
      {startByte, endByte: startByte + encoder.encode(quote).length});
    await mutate(db, id, {type: 'ingest', source}, bytes);
    return {status: 'saved', id};
  });
}

export function removeReading(id: string) {
  return navigator.locks.request('memoed-chrome-library', async () => {
    const db = await store();
    const source = await db.source(id);
    if (source?.status === 'active') await mutate(db, id, {type: 'delete', source, recordedAtMs: Date.now()});
  });
}

export function findEvidence(id: string, question: string, excerpt: string) {
  if (!excerpt.trim()) return [];
  const {source} = webSource(id, excerpt, Date.now());
  const result = coreResult<{cards: {excerpt: string}[]}>('source_search', {spec: {ownerId: OWNER, query: question, sourceIds: [id],
    timeFilter: null, limit: 1}, sources: [source]});
  return result.cards.map(card => card.excerpt);
}
