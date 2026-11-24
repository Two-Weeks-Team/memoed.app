export const limit = 44 * 1024;
const fields = ['ownerId', 'workspaceId', 'requesterId', 'requesterSessionId', 'origin', 'companionOrigin',
  'companionSessionId', 'runId', 'effectId', 'effectSha256', 'payloadSha256', 'nonce'];
const utf8 = new TextEncoder();

export const encode = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');

export function decode(value, min, max) {
  if (typeof value !== 'string' || value.length > Math.ceil(max * 4 / 3) || /[^A-Za-z0-9_-]/u.test(value)) throw new TypeError('encoding');
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
  if (bytes.length < min || bytes.length > max || encode(bytes) !== value) throw new TypeError('encoding');
  return bytes;
}

export async function mailboxKey(code) {
  const key = decode(code, 32, 32);
  try { return await crypto.subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']); }
  finally { key.fill(0); }
}

function aad(capability, direction) {
  if (!['request', 'result'].includes(direction) || !fields.every((field) => typeof capability[field] === 'string')) throw new TypeError('binding');
  return utf8.encode(JSON.stringify(['memoed-windows-mailbox@1', direction, ...fields.map((field) => capability[field])]));
}

export async function seal(key, capability, direction, message) {
  const body = utf8.encode(JSON.stringify(message));
  try {
    if (body.length > limit - 16) throw new RangeError('mailbox size');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const wire = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(capability, direction) }, key, body);
    return { version: 1, iv: encode(iv), ciphertext: encode(new Uint8Array(wire)) };
  } finally { body.fill(0); }
}

export async function open(key, capability, direction, box) {
  if (!box || box.version !== 1 || Object.keys(box).length !== 3) throw new TypeError('envelope');
  const iv = decode(box.iv, 12, 12);
  const ciphertext = decode(box.ciphertext, 17, limit);
  const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(capability, direction) }, key, ciphertext));
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plaintext)); }
  finally { plaintext.fill(0); }
}
