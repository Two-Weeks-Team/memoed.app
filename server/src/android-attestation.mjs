// Android Key Attestation for device enrollment (register_android_device).
// The device generates its P-256 signing key in Android Keystore with the
// server-issued challenge and sends the certificate chain. The server checks:
//   - every certificate is signed by the next and the last is a self-signed
//     Google hardware attestation root (pinned by public key);
//   - no certificate serial is on Google's attestation revocation status list;
//   - the leaf key equals the enrolled public key and is a hardware-generated
//     EC P-256 signing key (TEE or StrongBox);
//   - the attestation challenge is an unexpired challenge the server issued to
//     this owner, workspace and session, consumed once by the enrollment;
//   - the attesting application is an allowed package, signed by its configured
//     certificate, and matches the Firebase app ID being enrolled.
// Certificate validity dates are not enforced: Google states that factory
// attestation keys with expired certificates remain trustworthy unless revoked
// (https://developer.android.com/privacy-and-security/security-key-attestation).
import { X509Certificate, createHash, randomBytes } from 'node:crypto';

import { googleAttestationRootPems } from './android-attestation-roots.mjs';
import { workspacePaths } from './authority.mjs';
import { children, expect, readBoolean, readSmallInteger, readTlv, sequence, tags, value } from './der.mjs';

export const releasePackage = 'co.twoweeks.memoedagent';
export const debugPackage = 'co.twoweeks.memoedagent.debug';
export const androidPackages = Object.freeze([releasePackage, debugPackage]);
export const attestationStatusUrl = 'https://android.googleapis.com/attestation/status';

const challengeLifetimeMs = 120_000;
const keepMs = 24 * 60 * 60_000;
const keyDescriptionOid = Buffer.from([0x2b, 0x06, 0x01, 0x04, 0x01, 0xd6, 0x79, 0x02, 0x01, 0x11]);
const basicConstraintsOid = Buffer.from([0x55, 0x1d, 0x13]);
const keyUsageOid = Buffer.from([0x55, 0x1d, 0x0f]);
const bootStates = new Map([[0, 'verified'], [1, 'self_signed'], [2, 'unverified'], [3, 'failed']]);
const securityLevels = new Map([[1, 'trusted_environment'], [2, 'strongbox']]);
const purposeSign = 2;
const purposeVerify = 3;
const algorithmEc = 3;
const curveP256 = 1;
const originGenerated = 0;
const tag = { purpose: 1, algorithm: 2, keySize: 3, ecCurve: 10, origin: 702, rootOfTrust: 704, applicationId: 709 };
const id = (text) => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(text);
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function denied(reason) {
  return Object.assign(new Error('provisioning_denied'), { code: 'provisioning_denied', reason });
}

function base64url(text, max) {
  if (typeof text !== 'string' || text.length === 0 || text.length > max || /[^A-Za-z0-9_-]/u.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.toString('base64url') === text ? bytes : null;
}

// enrollmentProof: the attestation chain, leaf first, each certificate as
// unpadded base64url DER, joined by '.'.
export function encodeAttestationChain(ders) {
  return ders.map((der) => Buffer.from(der).toString('base64url')).join('.');
}

function decodeChain(proof) {
  if (typeof proof !== 'string' || proof.length > 24_576) throw denied('chain_encoding');
  const parts = proof.split('.');
  if (parts.length < 2 || parts.length > 10) throw denied('chain_length');
  return parts.map((part) => {
    const der = base64url(part, 8_192);
    if (!der) throw denied('chain_encoding');
    try { return { der, certificate: new X509Certificate(der) }; }
    catch { throw denied('chain_encoding'); }
  });
}

// Returns the certificate's extensions as { oid, value } (value is the extnValue octets).
function extensions(der) {
  try {
    const certificate = sequence(der, readTlv(der));
    const tbs = sequence(der, certificate[0]);
    const wrapper = tbs.find((item) => item.tagClass === 2 && item.tagNumber === 3 && item.constructed);
    if (!wrapper) return [];
    const [list] = children(der, wrapper);
    return sequence(der, list).map((extension) => {
      const fields = sequence(der, extension);
      return { oid: Buffer.from(value(der, expect(fields[0], 0, tags.oid, false))),
        value: value(der, expect(fields.at(-1), 0, tags.octetString, false)) };
    });
  } catch { throw denied('chain_encoding'); }
}

function only(list, oid) {
  const found = list.filter((extension) => extension.oid.equals(oid));
  return found.length === 0 ? null : found.length === 1 ? found[0].value : (() => { throw denied('duplicate_extension'); })();
}

function basicConstraints(list) {
  const encoded = only(list, basicConstraintsOid);
  if (!encoded) return { ca: false, pathLen: null };
  try {
    const fields = sequence(encoded, readTlv(encoded));
    let index = 0;
    const ca = fields[index]?.tagNumber === tags.boolean ? readBoolean(encoded, fields[index++]) : false;
    const pathLen = fields[index] ? readSmallInteger(encoded, fields[index++]) : null;
    if (index !== fields.length) throw new Error('fields');
    return { ca, pathLen };
  } catch { throw denied('chain_encoding'); }
}

function keyCertSign(list) {
  const encoded = only(list, keyUsageOid);
  if (!encoded) return true;
  try {
    const bits = readTlv(encoded);
    if (bits.tagClass !== 0 || bits.tagNumber !== 3 || bits.constructed || bits.length < 2) throw new Error('bits');
    return (encoded[bits.start + 1] & 0x04) !== 0;
  } catch { throw denied('chain_encoding'); }
}

function authorizationList(bytes, tlv) {
  const entries = new Map();
  for (const item of sequence(bytes, tlv)) {
    if (item.tagClass !== 2 || !item.constructed || entries.has(item.tagNumber)) throw denied('authorization_list');
    const inner = children(bytes, item);
    if (inner.length !== 1) throw denied('authorization_list');
    entries.set(item.tagNumber, inner[0]);
  }
  return entries;
}

function rootOfTrust(bytes, tlv) {
  try {
    const fields = sequence(bytes, tlv);
    if (fields.length < 3) throw new Error('fields');
    expect(fields[0], 0, tags.octetString, false);
    return { deviceLocked: readBoolean(bytes, fields[1]),
      verifiedBootState: readSmallInteger(bytes, expect(fields[2], 0, tags.enumerated, false)) };
  } catch { throw denied('root_of_trust'); }
}

function integerSet(bytes, tlv) {
  return children(bytes, expect(tlv, 0, tags.set, true)).map((item) => readSmallInteger(bytes, item));
}

function applicationId(bytes, tlv) {
  const encoded = value(bytes, expect(tlv, 0, tags.octetString, false));
  const [packages, digests] = sequence(encoded, readTlv(encoded));
  const packageInfos = children(encoded, expect(packages, 0, tags.set, true)).map((info) => {
    const [name, version] = sequence(encoded, info);
    readSmallInteger(encoded, version);
    return Buffer.from(value(encoded, expect(name, 0, tags.octetString, false))).toString('utf8');
  });
  const signatureDigests = children(encoded, expect(digests, 0, tags.set, true))
    .map((item) => Buffer.from(value(encoded, expect(item, 0, tags.octetString, false))).toString('hex'));
  return { packageInfos, signatureDigests };
}

// Parses KeyDescription (attestation extension, schema version 3 and later).
export function parseKeyDescription(bytes) {
  try {
    const fields = sequence(bytes, readTlv(bytes));
    if (fields.length < 8) throw denied('key_description');
    return {
      attestationVersion: readSmallInteger(bytes, fields[0]),
      attestationSecurityLevel: readSmallInteger(bytes, expect(fields[1], 0, tags.enumerated, false)),
      keyMintVersion: readSmallInteger(bytes, fields[2]),
      keyMintSecurityLevel: readSmallInteger(bytes, expect(fields[3], 0, tags.enumerated, false)),
      challenge: Buffer.from(value(bytes, expect(fields[4], 0, tags.octetString, false))),
      softwareEnforced: authorizationList(bytes, fields[6]),
      hardwareEnforced: authorizationList(bytes, fields[7]),
      bytes,
    };
  } catch (error) {
    if (error?.code === 'provisioning_denied') throw error;
    throw denied('key_description');
  }
}

function serialKey(hex) {
  return String(hex).toLowerCase().replace(/^0+(?=.)/u, '');
}

// Fetches Google's attestation status list, honoring Cache-Control max-age.
// Enrollment fails closed while no list newer than maxStaleMs is available.
export function createAttestationStatusList({ fetchImpl = fetch, clock = Date.now, url = attestationStatusUrl,
  maxStaleMs = 7 * 24 * 60 * 60_000, log = () => {} } = {}) {
  let cached = null;
  let pending = null;
  async function refresh() {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error('status_list_http');
    const text = await response.text();
    if (text.length > 16 * 1024 * 1024) throw new Error('status_list_size');
    const entries = JSON.parse(text)?.entries;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('status_list_shape');
    const revoked = new Set(Object.keys(entries).map(serialKey));
    const maxAge = /max-age=([0-9]{1,7})/u.exec(response.headers.get('cache-control') ?? '')?.[1];
    const now = clock();
    cached = { revoked, fetchedAtMs: now, freshUntilMs: now + Math.min(Number(maxAge ?? 3_600), 86_400) * 1000 };
  }
  return {
    async revokedSerials() {
      const now = clock();
      if (!cached || now >= cached.freshUntilMs) {
        pending ??= refresh().catch((error) => {
          log({ event: 'attestation_status_refresh_failed', at: new Date(clock()).toISOString(),
            error: /^[a-z_]{1,40}$/u.test(error?.message ?? '') ? error.message : 'fetch_failed',
            cachedAgeMs: cached ? clock() - cached.fetchedAtMs : null });
        }).finally(() => { pending = null; });
        await pending;
      }
      if (!cached || clock() - cached.fetchedAtMs > maxStaleMs) throw denied('status_list_unavailable');
      return cached.revoked;
    },
  };
}

// apps: [{ packageName, firebaseAppId, signingCertSha256 }] (lowercase hex).
// The debug package is admitted only with allowDebugPackage (MEMOED_ALLOW_DEBUG_ANDROID_APP=1).
export function validAndroidApps(apps, { allowDebugPackage = false } = {}) {
  if (!Array.isArray(apps) || apps.length === 0 || apps.length > androidPackages.length) return false;
  if (!allowDebugPackage && apps.some((app) => app?.packageName === debugPackage)) return false;
  const packages = new Set();
  const appIds = new Set();
  for (const app of apps) {
    if (!app || !androidPackages.includes(app.packageName) || packages.has(app.packageName)
      || typeof app.firebaseAppId !== 'string' || !/^1:[0-9]{1,20}:android:[0-9a-f]{1,64}$/u.test(app.firebaseAppId)
      || appIds.has(app.firebaseAppId) || typeof app.signingCertSha256 !== 'string'
      || !/^[0-9a-f]{64}$/u.test(app.signingCertSha256)) return false;
    packages.add(app.packageName);
    appIds.add(app.firebaseAppId);
  }
  return true;
}

// allowUnverifiedBoot (MEMOED_ANDROID_ALLOW_UNVERIFIED_BOOT=1) admits an unlocked bootloader or a
// self-signed/unverified boot; a Failed boot state or a missing rootOfTrust is always refused.
export function createAndroidKeyAttestation({ store, apps, statusList, clock = Date.now, rootPems = googleAttestationRootPems,
  allowDebugPackage = false, allowUnverifiedBoot = false }) {
  if (typeof store?.runTransaction !== 'function' || !validAndroidApps(apps, { allowDebugPackage })
    || typeof statusList?.revokedSerials !== 'function'
    || !Array.isArray(rootPems) || rootPems.length === 0) throw new TypeError('invalid_android_attestation');
  const anchors = new Set(rootPems.map((pem) => sha256(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' }))));
  const appsById = new Map(apps.map((app) => [app.firebaseAppId, app]));

  async function verifyChain(chain) {
    const revoked = await statusList.revokedSerials();
    // Structure first, so a malformed CA is named as such rather than as a signature failure.
    chain.forEach(({ der, certificate }, index) => {
      const list = extensions(der);
      const constraints = basicConstraints(list);
      const attestationCount = list.filter((extension) => extension.oid.equals(keyDescriptionOid)).length;
      if (index === 0) {
        if (constraints.ca) throw denied('leaf_ca');
        if (attestationCount > 1) throw denied('duplicate_extension');
        return;
      }
      // The attestation extension belongs to the leaf only.
      if (attestationCount > 0) throw denied('extension_position');
      if (!constraints.ca) throw denied('chain_ca');
      if (!keyCertSign(list)) throw denied('chain_key_usage');
      if (!certificate.ca) throw denied('chain_ca');
      // CA certificates below this one (the leaf is not counted).
      if (constraints.pathLen !== null && index - 1 > constraints.pathLen) throw denied('chain_path_length');
    });
    for (let index = 0; index < chain.length; index++) {
      const { certificate } = chain[index];
      const issuer = chain[index + 1]?.certificate ?? certificate;
      let signed = false;
      try { signed = certificate.checkIssued(issuer) && certificate.verify(issuer.publicKey); } catch { signed = false; }
      if (!signed) throw denied('chain_signature');
      if (revoked.has(serialKey(certificate.serialNumber))) throw denied('revoked');
    }
    const root = chain.at(-1).certificate;
    if (!anchors.has(sha256(root.publicKey.export({ type: 'spki', format: 'der' })))) throw denied('root');
  }

  function checkKey(description, leaf, spki) {
    const leafSpki = leaf.publicKey.export({ type: 'spki', format: 'der' });
    if (!Buffer.from(leafSpki).equals(spki)) throw denied('public_key');
    if (description.attestationVersion < 3) throw denied('attestation_version');
    const level = securityLevels.get(description.attestationSecurityLevel);
    if (!level || !securityLevels.has(description.keyMintSecurityLevel)) throw denied('security_level');
    const { bytes, hardwareEnforced: hardware } = description;
    for (const field of [tag.purpose, tag.algorithm, tag.ecCurve, tag.origin]) {
      if (!hardware.has(field)) throw denied('key_properties');
    }
    const purposes = integerSet(bytes, hardware.get(tag.purpose));
    if (!purposes.includes(purposeSign) || !purposes.every((purpose) => purpose === purposeSign || purpose === purposeVerify)) {
      throw denied('key_purpose');
    }
    if (readSmallInteger(bytes, hardware.get(tag.algorithm)) !== algorithmEc
      || readSmallInteger(bytes, hardware.get(tag.ecCurve)) !== curveP256
      || (hardware.has(tag.keySize) && readSmallInteger(bytes, hardware.get(tag.keySize)) !== 256)
      || readSmallInteger(bytes, hardware.get(tag.origin)) !== originGenerated) throw denied('key_properties');
    if (!hardware.has(tag.rootOfTrust)) throw denied('root_of_trust');
    const trust = rootOfTrust(bytes, hardware.get(tag.rootOfTrust));
    const state = bootStates.get(trust.verifiedBootState);
    if (!state || state === 'failed' || (!allowUnverifiedBoot && (!trust.deviceLocked || state !== 'verified'))) {
      throw denied('root_of_trust');
    }
    return { level, deviceLocked: trust.deviceLocked, verifiedBootState: state };
  }

  function checkApplication(description, firebaseAppId) {
    const app = appsById.get(firebaseAppId);
    if (!app) throw denied('firebase_app');
    const encoded = description.softwareEnforced.get(tag.applicationId) ?? description.hardwareEnforced.get(tag.applicationId);
    if (!encoded) throw denied('application_id');
    let parsed;
    try { parsed = applicationId(description.bytes, encoded); } catch { throw denied('application_id'); }
    if (parsed.packageInfos.length !== 1 || parsed.packageInfos[0] !== app.packageName) throw denied('package');
    if (parsed.signatureDigests.length === 0 || !parsed.signatureDigests.every((digest) => digest === app.signingCertSha256)) {
      throw denied('signing_certificate');
    }
    return app.packageName;
  }

  return {
    // Owner-only route: one challenge per enrollment attempt, valid for 120 s.
    async issueChallenge(actor, command) {
      if (!command || Object.keys(command).length !== 3 || !id(command.workspaceId) || !id(command.sessionId)) {
        throw denied('challenge_request');
      }
      const paths = workspacePaths(actor.ownerId, command.workspaceId);
      const challenge = randomBytes(32).toString('base64url');
      return store.runTransaction(async (tx) => {
        const path = paths('androidEnrollmentChallenges', challenge);
        if (await tx.get(path)) throw denied('challenge_collision');
        const issuedAtMs = clock();
        if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs < 0) throw new Error('invalid_clock');
        const expiresAtMs = issuedAtMs + challengeLifetimeMs;
        tx.set(path, { sessionId: command.sessionId, issuedAtMs, expiresAtMs, deleteAfterMs: issuedAtMs + keepMs });
        return { challenge, expiresAtMs };
      });
    },
    // verifyEnrollment port of createAndroidDeviceEnrollment. The returned
    // evidenceId is unique per challenge, so the enrollment transaction admits
    // each challenge once.
    async verifyEnrollment({ ownerId, workspaceId, sessionId, firebaseAppId, publicKey, enrollmentProof }) {
      const spki = base64url(publicKey, 160);
      if (!spki) throw denied('public_key');
      const chain = decodeChain(enrollmentProof);
      await verifyChain(chain);
      const extension = only(extensions(chain[0].der), keyDescriptionOid);
      if (!extension) throw denied('key_description');
      const description = parseKeyDescription(extension);
      const { level: securityLevel, deviceLocked, verifiedBootState } = checkKey(description, chain[0].certificate, spki);
      const packageName = checkApplication(description, firebaseAppId);
      if (description.challenge.length !== 32) throw denied('challenge');
      const challenge = description.challenge.toString('base64url');
      const record = await store.runTransaction((tx) => tx.get(workspacePaths(ownerId, workspaceId)('androidEnrollmentChallenges', challenge)));
      const now = clock();
      if (record?.sessionId !== sessionId || !(now >= record.issuedAtMs && now < record.expiresAtMs)) throw denied('challenge');
      return {
        evidenceId: 'android-attestation:' + sha256(challenge),
        expiresAtMs: record.expiresAtMs,
        attestation: { securityLevel, packageName, attestationVersion: description.attestationVersion, deviceLocked, verifiedBootState },
      };
    },
  };
}
