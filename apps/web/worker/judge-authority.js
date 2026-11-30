import { judgeDenied } from './judge-access.js';

const upstreamPaths = new Map([
  ['/api/judge/authority/control', '/v0/authority'],
  ['/api/judge/authority/verify', '/v0/web-question-verification'],
]);

export async function forwardJudgeAuthority(request, env, url, path) {
  const destination = upstreamPaths.get(path);
  if (!destination) return judgeDenied(404);
  const headers = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
  if (request.headers.get('Origin') !== url.origin) return new Response(null, { status: 403, headers });
  const key = env.MEMOED_JUDGE_AUTHORITY_PROXY_KEY;
  if (typeof key !== 'string' || key.length < 32) return Response.json({ error: 'authority_unavailable' }, { status: 503, headers });
  const incoming = request.headers;
  if (!incoming.get('Content-Type')?.startsWith('application/json') || !request.body) {
    return Response.json({ error: 'invalid_content_type' }, { status: 415, headers });
  }
  if (!incoming.get('Authorization') || !incoming.get('X-Firebase-AppCheck')) {
    return Response.json({ error: 'authentication_required' }, { status: 401, headers });
  }
  const upstream = new Headers({
    'Content-Type': 'application/json',
    Authorization: incoming.get('Authorization'),
    'X-Firebase-AppCheck': incoming.get('X-Firebase-AppCheck'),
    'X-Memoed-Judge-Proxy': key,
  });
  const proof = incoming.get('X-Memoed-Requester-Proof');
  if (proof) upstream.set('X-Memoed-Requester-Proof', proof);
  try {
    const response = await fetch(new URL(destination, 'https://api.memoed.app'), {
      method: 'POST', headers: upstream, body: request.body, redirect: 'error',
    });
    return new Response(response.body, {
      status: response.status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    });
  } catch {
    return Response.json({ error: 'authority_unavailable' }, { status: 502, headers });
  }
}
