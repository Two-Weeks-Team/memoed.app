import { randomBytes } from 'node:crypto';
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
