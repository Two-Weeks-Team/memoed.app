import { DurableObject } from 'cloudflare:workers';
import { seedRevision } from '../assets/demo/corpus.json';
import { INITIAL_SOURCES } from '../src/workspace/data.js';
import { createDemoRoomPolicy } from './demo-room.js';
import { isJudge, judgeDenied, judgeDestination, judgeEntry, judgeRedirect, privateJudgeResponse } from './judge-access.js';
import { forwardJudgeAuthority } from './judge-authority.js';

const routePrefix = '/api/demo/';
const cookieName = 'memoed_demo_lease';
const routes = new Map([['status', 'GET'], ['claim', 'POST'], ['activity', 'POST'], ['release', 'POST']]);
const tabHeader = 'X-Memoed-Demo-Tab';

const workspaceClientAssets = new Set([
  '/workspace/workspace.css',
  '/workspace/workspace.js',
  '/workspace/data.js',
  '/workspace/shared.js',
  '/workspace/storage.js',
  '/workspace/chrome-setup.js',
  '/workspace/chrome-reading.js',
  '/workspace/judge-comparison.js',
  '/workspace/source-question.js',
  '/workspace/open-goal.js',
]);

const publicSampleIds = new Set(INITIAL_SOURCES.map(source => source.id));
const publicPreviewParams = new Set(['preview', 'view', 'open', 'q']);

function isWorkspacePreview(url) {
  if (url.pathname !== '/workspace/') return false;
  if (url.search === '?view=capture') return true;

  const params = url.searchParams;
  if (params.get('preview') !== '1') return false;
  if ([...params.keys()].some(key => !publicPreviewParams.has(key) || params.getAll(key).length !== 1)) return false;

  const sourceId = params.get('open');
  if (sourceId !== null && !publicSampleIds.has(sourceId)) return false;

  const view = params.get('view');
  const query = params.get('q');
  if (query !== null) return view === null && query.length > 0 && query.length <= 140;
  return view === 'memories' || view === 'preparation';
}

function json(value, status = 200, extra = {}) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', ...extra } });
}

function leaseToken(request) {
  const cookie = request.headers.get('Cookie') ?? '';
  return cookie.split(';').map((value) => value.trim())
    .find((value) => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
}

function cookieFor(url, token) {
  return `${cookieName}=${token}; Path=${routePrefix}; Max-Age=600; HttpOnly; SameSite=Strict${url.protocol === 'https:' ? '; Secure' : ''}`;
}

async function readJson(request) {
  if (!request.headers.get('Content-Type')?.startsWith('application/json') || !request.body) return null;
  const stream = request.body.getReader();
  try {
    let size = 0;
    let text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    for (;;) {
      const { value, done } = await stream.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.length;
      if (size > 512) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    await stream.cancel().catch(() => {});
  }
}

export class DemoRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS room (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL)');
    this.policy = createDemoRoomPolicy({
      randomToken: () => crypto.randomUUID(),
      seedRevision,
      store: {
        read() {
          const row = sql.exec('SELECT snapshot FROM room WHERE id = 1').toArray()[0];
          return row ? JSON.parse(row.snapshot) : undefined;
        },
        write(snapshot) {
          sql.exec('INSERT OR REPLACE INTO room VALUES (1, ?)', JSON.stringify(snapshot));
        },
      },
    });
  }

  async scheduleAlarm() {
    const scheduled = await this.ctx.storage.getAlarm();
    const next = this.policy.nextAlarm();
    if (scheduled === next) return;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async alarm() {
    this.policy.status();
    await this.scheduleAlarm();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const operation = url.pathname.slice(routePrefix.length);
    if (!routes.has(operation)) return json({ error: 'not_found' }, 404);
    if (routes.get(operation) !== request.method) return json({ error: 'method_not_allowed' }, 405);
    const tabId = request.headers.get(tabHeader);
    const token = leaseToken(request);
    const validTab = /^[a-f0-9-]{36}$/.test(tabId ?? '');
    const identity = { tabId: validTab ? tabId : undefined, token };
    if (operation === 'status') {
      const state = this.policy.status(identity);
      await this.scheduleAlarm();
      return json(state);
    }
    if (!validTab || request.headers.get('Origin') !== url.origin) {
      return json({ error: 'invalid_origin_or_tab' }, 403);
    }

    const input = await readJson(request);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return json({ error: 'invalid_input' }, 400);
    if (operation === 'claim') {
      const result = this.policy.claim(identity);
      await this.scheduleAlarm();
      const headers = result.token ? { 'Set-Cookie': cookieFor(url, result.token) } : {};
      return json(result.snapshot, result.token || result.snapshot.mine ? 200 : 409, headers);
    }
    identity.generation = input.generation;
    const result = operation === 'activity'
      ? this.policy.activity(identity, input)
      : this.policy.release(identity);
    await this.scheduleAlarm();
    // A delayed release must not clear a newer tab's cookie.
    return json(result, result.accepted ? 200 : 409);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    let path;
    try {
      path = decodeURIComponent(url.pathname).replace(/[/\\]+/g, '/');
      path = new URL(url.origin + path).pathname;
    } catch {
      return new Response(null, { status: 400 });
    }
    if (path === '/for-judge' || path === '/for-judge/' || path === '/for-judge/index.html') {
      return judgeEntry(request, env, url);
    }
    const workspace = /^\/workspace(?:\.html|\/|$)/.test(path);
    const legacy = path === '/demo' || path.startsWith('/demo/') || path.startsWith(routePrefix);
    const localLegacy = String(env.MEMOED_LEGACY_DEMO_LOCAL) === '1' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    // The isolated legacy test uses a personal workspace on the same loopback origin.
    if (localLegacy && (legacy || workspace)) {
      if (path.startsWith(routePrefix)) return env.DEMO_ROOM.getByName('public-demo-v1').fetch(request);
      return env.ASSETS.fetch(request);
    }
    const api = /^\/api\/(?:demo|judge)(?:\/|$)/.test(path);
    if (!workspace && !legacy && !api) return env.ASSETS.fetch(request);

    if ((request.method === 'GET' || request.method === 'HEAD') && (isWorkspacePreview(url) || workspaceClientAssets.has(path))) {
      return env.ASSETS.fetch(request);
    }

    const admitted = await isJudge(request, env);
    const navigation = workspace && /^\/workspace(?:\.html|\/index(?:\.html)?|\/?)$/.test(path);
    const legacyEntry = /^\/demo(?:\/index(?:\.html)?|\/?)$/.test(path);
    if (legacyEntry) return judgeRedirect(admitted ? judgeDestination : '/for-judge/');
    if (!admitted) return navigation ? judgeRedirect('/for-judge/') : judgeDenied();
    if (path.startsWith('/api/judge/authority/')) return forwardJudgeAuthority(request, env, url, path);
    if (legacy || api) return judgeDenied(404);
    const asset = await env.ASSETS.fetch(request);
    const response = navigation && asset.headers.get('Content-Type')?.includes('text/html')
      ? new HTMLRewriter().on('html', { element: element => element.setAttribute('data-judge-locked', '') }).transform(asset)
      : asset;
    return privateJudgeResponse(response);
  },
};
