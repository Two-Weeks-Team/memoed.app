const identityFields = [
  'ownerId', 'workspaceId', 'requesterId', 'requesterSessionId', 'companionSessionId', 'keyId',
  'runId', 'effectId', 'reservationId', 'authorizationId', 'sdkVersion', 'transportId', 'surface',
  'modelProfileId', 'modelConfigDigest',
];
const digestFields = ['policyDigest', 'effectSha256', 'payloadSha256', 'scopeDigest', 'modelProfileSha256'];
const integerFields = ['version', 'leaseGeneration', 'epoch', 'sourceRevision', 'issuedAtMs', 'expiresAtMs', 'deadlineMs'];
const subjectFields = [
  'ownerId', 'workspaceId', 'requesterId', 'requesterSessionId', 'origin', 'context', 'companionOrigin', 'companionSessionId',
];
const signedFields = [
  ...identityFields, ...digestFields, ...integerFields, 'origin', 'context', 'companionOrigin',
  'kind', 'requestedMode', 'nonce',
].sort();
const optionalDigestFields = ['queryDigest', 'mediaSha256'];
const modes = new Set(['only_on_device', 'only_in_cloud', 'prefer_on_device', 'prefer_in_cloud']);
const signatureAlgorithm = { name: 'ECDSA', hash: 'SHA-256' };

const token = (value, max = 128) => typeof value === 'string' && value.length > 0
  && value.length <= max && !/[^A-Za-z0-9._:-]/u.test(value);
const digest = (value) => typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value);
const integer = (value) => Number.isSafeInteger(value) && value >= 0;
const exact = (object, fields) => object && typeof object === 'object' && !Array.isArray(object)
  && Object.keys(object).length === fields.length && fields.every((name) => Object.hasOwn(object, name));

const audioTypes = new Set(['audio/wav', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/flac', 'audio/webm']);

// These are the same bounded metadata fields Core produced for one PTT capture.
export function validPttAudioManifest(manifest) {
  const manifestFields = ['contextRef', 'clockDomain', 'acquisitionStartMs', 'acquisitionEndMs', 'audioSegments', 'frames'];
  const segmentFields = ['id', 'sha256', 'mimeType', 'startMs', 'endMs', 'serializedBytes'];
  if (!exact(manifest, manifestFields) || !token(manifest.contextRef) || !token(manifest.clockDomain)
    || !Array.isArray(manifest.frames) || manifest.frames.length !== 0
    || !Array.isArray(manifest.audioSegments) || manifest.audioSegments.length !== 1) return false;
  const { acquisitionStartMs: start, acquisitionEndMs: end } = manifest;
  const segment = manifest.audioSegments[0];
  return integer(start) && integer(end) && start < end && end - start <= 30_000
    && exact(segment, segmentFields) && token(segment.id) && digest(segment.sha256) && audioTypes.has(segment.mimeType)
    && integer(segment.startMs) && integer(segment.endMs)
    && start <= segment.startMs && segment.startMs < segment.endMs && segment.endMs <= end
    && integer(segment.serializedBytes) && segment.serializedBytes > 0 && segment.serializedBytes <= 10 * 1024 * 1024;
}

function httpsOrigin(value) {
  if (typeof value !== 'string' || value.length > 512) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
}

function serializedRequester(origin, context) {
  if (context === 'chrome_extension') {
    return typeof origin === 'string' && origin.length === 51
      && /^chrome-extension:\/\/[a-p]{32}$/u.test(origin);
  }
  return context === 'windows_runtime' && httpsOrigin(origin);
}

export function validSignedFields(value) {
  const optional = optionalDigestFields.filter((name) => value && Object.hasOwn(value, name));
  return exact(value, [...signedFields, ...optional]) && value.version === 2
    && optional.every((name) => (name === 'mediaSha256' && value[name] === null) || digest(value[name]))
    && identityFields.every((name) => token(value[name], name === 'effectId' || name === 'reservationId'
      || (name === 'authorizationId' && value.kind === 'measure_input') ? 149 : 128))
    && digestFields.every((name) => digest(value[name])) && integerFields.every((name) => integer(value[name]))
    && value.leaseGeneration > 0 && value.sourceRevision > 0
    && serializedRequester(value.origin, value.context) && httpsOrigin(value.companionOrigin)
    && (value.kind === 'measure_input' ? value.reservationId === 'unreserved'
      : value.kind === 'invoke_sdk' && value.reservationId !== 'unreserved')
    && modes.has(value.requestedMode)
    && typeof value.nonce === 'string' && value.nonce.length >= 22 && value.nonce.length <= 128
    && !/[^A-Za-z0-9_-]/u.test(value.nonce)
    && value.issuedAtMs < value.expiresAtMs && value.expiresAtMs <= value.deadlineMs
    && value.expiresAtMs - value.issuedAtMs <= 30_000;
}

function keyIs(key, type, usage) {
  return key?.type === type && key.algorithm?.name === 'ECDSA'
    && key.algorithm.namedCurve === 'P-256' && key.usages.includes(usage);
}

export function capabilityBytes(value) {
  const fields = [...signedFields, ...optionalDigestFields].sort();
  return new TextEncoder().encode(JSON.stringify(Object.fromEntries(fields.map((name) => [name, value[name]]))));
}

function base64url(value) {
  return btoa(String.fromCharCode(...value)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function decodeSignature(signature) {
  if (typeof signature !== 'string' || signature.length !== 86 || /[^A-Za-z0-9_-]/u.test(signature)) return null;
  const decoded = Uint8Array.from(atob(signature.replaceAll('-', '+').replaceAll('_', '/') + '=='),
    (char) => char.charCodeAt(0));
  return decoded.byteLength === 64 && base64url(decoded) === signature ? decoded : null;
}

// The expected subject comes from provisioning and the channel's attested sender.
export async function verifyServerCapability(input, trustedKeys, expectedSubject, nowMs) {
  try {
    const { signature, ...fields } = structuredClone(input);
    if (!validSignedFields(fields) || !integer(nowMs) || nowMs < fields.issuedAtMs || nowMs >= fields.expiresAtMs
      || !subjectFields.every((name) => fields[name] === expectedSubject?.[name])) return false;
    const key = trustedKeys.get(fields.keyId);
    const bytes = decodeSignature(signature);
    return !!bytes && keyIs(key, 'public', 'verify')
      && await crypto.subtle.verify(signatureAlgorithm, key, bytes, capabilityBytes(fields));
  } catch {
    return false;
  }
}
