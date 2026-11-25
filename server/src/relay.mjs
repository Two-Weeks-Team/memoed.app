import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { capabilityBytes, validSignedFields, verifyServerCapability } from '../authority/capability-wire.mjs';

const algorithm = { name: 'ECDSA', hash: 'SHA-256' };

function p256Key(key, use, kind) {
  return key?.type === kind && key.algorithm?.name === 'ECDSA' && key.algorithm.namedCurve === 'P-256' && key.usages.includes(use);
}

export async function checkSigner(signer, keys) {
  if (typeof signer?.keyId !== 'string' || !(keys instanceof Map)
    || !p256Key(signer.privateKey, 'sign', 'private') || !p256Key(keys.get(signer.keyId), 'verify', 'public')) {
    throw new TypeError('invalid_relay_signer');
  }
  const proof = randomBytes(32);
  const signature = await crypto.subtle.sign(algorithm, signer.privateKey, proof);
  if (!await crypto.subtle.verify(algorithm, keys.get(signer.keyId), signature, proof)) {
    throw new TypeError('invalid_relay_signer');
  }
}

// Loads the relay P-256 signer from an unencrypted PKCS#8 PEM file and derives
// its verification key. Errors never include the file content.
export async function loadRelaySigner({ keyFile, keyId }) {
  if (typeof keyId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/u.test(keyId)
    || typeof keyFile !== 'string' || !isAbsolute(keyFile)) throw new TypeError('invalid_relay_signer');
  let pkcs8;
  let spki;
  try {
    const status = statSync(keyFile);
    if (!status.isFile() || status.size === 0 || status.size > 4_096) throw new Error('size');
    const privateKey = createPrivateKey({ key: readFileSync(keyFile, 'utf8'), format: 'pem' });
    if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      throw new Error('curve');
    }
    pkcs8 = privateKey.export({ type: 'pkcs8', format: 'der' });
    spki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  } catch { throw new TypeError('invalid_relay_signer'); }
  const curve = { name: 'ECDSA', namedCurve: 'P-256' };
  const signer = { keyId, privateKey: await crypto.subtle.importKey('pkcs8', pkcs8, curve, false, ['sign']) };
  const keys = new Map([[keyId, await crypto.subtle.importKey('spki', spki, curve, true, ['verify'])]]);
  await checkSigner(signer, keys);
  return { signer, keys };
}

export async function exportSigningKeys(keys) {
  return Promise.all([...keys.entries()].map(async ([keyId, key]) => {
    if (!p256Key(key, 'verify', 'public')) throw new TypeError('invalid_relay_signer');
    const spki = await crypto.subtle.exportKey('spki', key);
    return { keyId, spki: Buffer.from(spki).toString('base64url') };
  }));
}

export async function signServerCapability(privateKey, input) {
  const fields = structuredClone(input);
  if (!validSignedFields(fields) || !p256Key(privateKey, 'sign', 'private')) {
    throw Object.assign(new Error('invalid_capability'), { code: 'invalid_capability' });
  }
  const signature = await crypto.subtle.sign(algorithm, privateKey, capabilityBytes(fields));
  return { ...fields, signature: Buffer.from(signature).toString('base64url') };
}

export function createCapabilityRelay({ authority, signer, keys, clock = Date.now }) {
  return {
    async issue(actor, command) {
      const nonce = randomBytes(32).toString('base64url');
      const issued = await authority.issueRelayCapability(actor, command, { nonce, keyId: signer.keyId });
      if (!issued) return null;
      return signServerCapability(signer.privateKey, issued);
    },
    async consume(verifiedCompanion, workspaceId, input) {
      const capability = structuredClone(input);
      const companion = structuredClone(verifiedCompanion);
      if (!await verifyServerCapability(capability, keys, {
        ...capability, workspaceId, ownerId: companion.ownerId, companionSessionId: companion.companionSessionId,
      }, clock())) return false;
      return authority.consumeRelayCapability(companion, capability);
    },
  };
}
