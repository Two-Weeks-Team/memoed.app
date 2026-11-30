const cookieName = '__Host-memoed-judge';
const encoder = new TextEncoder();
const tokenShape = /^([0-9]{10})\.([0-9a-f-]{36})\.([0-9a-f]{64})$/;
const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
};

export const judgeDestination = '/workspace/?view=memories&open=src-judge-carmel-guide';

export function privateJudgeResponse(response) {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(privateHeaders)) headers.set(name, value);
  headers.append('Vary', 'Cookie');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function judgeRedirect(location, extra = {}) {
  return new Response(null, { status: 303, headers: { ...privateHeaders, Location: location, ...extra } });
}

export function judgeDenied(status = 401) {
  return Response.json({ error: status === 401 ? 'judge_access_required' : 'not_found' }, { status, headers: privateHeaders });
}

function config(env) {
  const hash = env.MEMOED_JUDGE_CODE_SHA256;
  const secret = env.MEMOED_JUDGE_SESSION_KEY;
  const end = Math.floor(Date.parse(env.MEMOED_JUDGE_ACCESS_END_UTC) / 1000);
  if (!/^[a-f0-9]{64}$/.test(hash ?? '') || typeof secret !== 'string' || secret.length < 32 || !Number.isFinite(end)) return null;
  return { hash, secret, end };
}

const seconds = () => Math.floor(Date.now() / 1000);
const bytes = value => Uint8Array.from(value.match(/../g), byte => Number.parseInt(byte, 16));
const hex = value => Array.from(new Uint8Array(value), byte => byte.toString(16).padStart(2, '0')).join('');
const message = (scope, expires, id) => encoder.encode(`memoed-judge.v1:${scope.hash}:${expires}:${id}`);
const signingKey = (secret) => crypto.subtle.importKey(
  'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
);

export async function isJudge(request, env) {
  const scope = config(env);
  if (!scope || scope.end <= seconds()) return false;
  const cookie = (request.headers.get('Cookie') ?? '').split(';').map(value => value.trim())
    .find(value => value.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const token = tokenShape.exec(cookie ?? '');
  if (!token || Number(token[1]) <= seconds() || Number(token[1]) > scope.end) return false;
  return crypto.subtle.verify('HMAC', await signingKey(scope.secret), bytes(token[3]), message(scope, token[1], token[2]));
}

export async function judgeEntry(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...privateHeaders, Allow: 'GET, HEAD' } });
  }
  if (!url.searchParams.has('code')) {
    return privateJudgeResponse(await env.ASSETS.fetch(new URL('/for-judge/', url), { method: request.method }));
  }
  const prefetch = request.headers.get('Sec-Purpose') ?? request.headers.get('Purpose') ?? '';
  const scope = config(env);
  const codes = url.searchParams.getAll('code');
  if (request.method !== 'GET' || /prefetch|prerender/i.test(prefetch) || !scope || scope.end <= seconds()
    || codes.length !== 1 || !/^[A-Za-z0-9_-]{32,128}$/.test(codes[0])) return judgeRedirect('/for-judge/');
  const hash = await crypto.subtle.digest('SHA-256', encoder.encode(codes[0]));
  if (!crypto.subtle.timingSafeEqual(hash, bytes(scope.hash))) return judgeRedirect('/for-judge/');
  const now = seconds();
  const expires = Math.min(scope.end, now + 12 * 60 * 60);
  const id = crypto.randomUUID();
  const signature = hex(await crypto.subtle.sign('HMAC', await signingKey(scope.secret), message(scope, expires, id)));
  const cookie = `${cookieName}=${expires}.${id}.${signature}; Path=/; Max-Age=${expires - now}; HttpOnly; Secure; SameSite=Lax`;
  return judgeRedirect(judgeDestination, { 'Set-Cookie': cookie });
}
