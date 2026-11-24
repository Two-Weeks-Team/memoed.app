import { encode } from './mailbox-crypto.mjs';

const utf8 = new TextEncoder();
const signing = { name: 'ECDSA', hash: 'SHA-256' };
const proofFields = ['ownerId', 'workspaceId', 'role', 'sessionId', 'generation', 'keyId', 'nonce', 'bodySha256',
  'issuedAtMs', 'expiresAtMs', 'explicitRequest'];

export async function companionSigner() {
  const generated = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const database = await new Promise((resolve, reject) => {
    const request = indexedDB.open('memoed-windows-device-v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('device');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction('device', 'readwrite');
      const device = transaction.objectStore('device');
      const read = device.get('signer');
      let key;
      read.onsuccess = () => {
        key = read.result ?? generated;
        if (!read.result) device.add(key, 'signer');
      };
      transaction.oncomplete = () => resolve(key);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally { database.close(); }
}

export function authority({ origin = location.origin, tokens, subject, signingKey, fetcher = fetch }) {
  const endpoint = new URL('/v0/authority', origin);
  if (endpoint.origin !== origin || endpoint.protocol !== 'https:') throw new TypeError('origin');
  const { ownerId, workspaceId, companionSessionId: sessionId } = subject ?? {};
  const role = 'companion';

  async function send(command, credentials, proof) {
    const response = await fetcher(endpoint, {
      method: 'POST', body: command, cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(8_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + credentials.auth,
        'x-firebase-appcheck': credentials.appCheck, ...(proof ? { 'x-memoed-requester-proof': proof } : {}) },
    });
    if (!response.ok) throw Object.assign(new Error('relay denied'), { status: response.status });
    const value = await response.json();
    if (!value.result) throw new Error('relay result');
    return value.result;
  }

  return {
    async execute(command) {
      const authorization = await tokens();
      const challenge = await send(JSON.stringify({ operation: 'issue_device_challenge', workspaceId, sessionId, role }), authorization);
      const body = JSON.stringify({ ...command, workspaceId });
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(body)));
      const bodySha256 = Array.from(hash, (value) => value.toString(16).padStart(2, '0')).join('');
      const proof = { ...challenge, ownerId, workspaceId, role, sessionId, bodySha256, explicitRequest: false };
      const signed = utf8.encode(JSON.stringify(['memoed-pair-proof@1', ...proofFields.map((field) => proof[field])]));
      const signature = encode(new Uint8Array(await crypto.subtle.sign(signing, signingKey, signed)));
      return send(body, authorization, encode(utf8.encode(JSON.stringify({ ...proof, signature }))));
    },
  };
}
