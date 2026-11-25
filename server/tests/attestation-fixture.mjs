// Builds synthetic Android Key Attestation chains (root -> intermediate -> leaf)
// with a KeyDescription extension. Synthetic roots only; real device chains are
// not part of these tests.
import { X509Certificate, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';

function length(size) {
  if (size < 0x80) return Buffer.from([size]);
  const bytes = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from(tag), length(content.length), content]);
const seq = (...items) => tlv([0x30], Buffer.concat(items));
const set = (...items) => tlv([0x31], Buffer.concat(items));
const octets = (bytes) => tlv([0x04], Buffer.from(bytes));
const utf8 = (text) => tlv([0x0c], Buffer.from(text, 'utf8'));
const bool = (flag) => tlv([0x01], Buffer.from([flag ? 0xff : 0]));
function integerBytes(value) {
  const bytes = [];
  let rest = BigInt(value);
  do { bytes.unshift(Number(rest & 0xffn)); rest >>= 8n; } while (rest > 0n);
  if (bytes[0] & 0x80) bytes.unshift(0);
  return Buffer.from(bytes);
}
const int = (value) => tlv([0x02], integerBytes(value));
const enumerated = (value) => tlv([0x0a], integerBytes(value));
function oid(text) {
  const parts = text.split('.').map(Number);
  const bytes = [40 * parts[0] + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [];
    let rest = part;
    do { chunk.unshift(rest & 0x7f); rest = Math.floor(rest / 128); } while (rest > 0);
    for (let index = 0; index < chunk.length - 1; index++) chunk[index] |= 0x80;
    bytes.push(...chunk);
  }
  return tlv([0x06], Buffer.from(bytes));
}
function explicit(number, content) {
  if (number < 31) return tlv([0xa0 | number], content);
  const chunk = [];
  let rest = number;
  do { chunk.unshift(rest & 0x7f); rest = Math.floor(rest / 128); } while (rest > 0);
  for (let index = 0; index < chunk.length - 1; index++) chunk[index] |= 0x80;
  return tlv([0xbf, ...chunk], content);
}
const time = (date) => tlv([0x18], Buffer.from(date.toISOString().replace(/[-:T]/gu, '').slice(0, 14) + 'Z'));
const name = (common) => seq(set(seq(oid('2.5.4.3'), utf8(common))));
const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));

const bits = (unused, ...bytes) => tlv([0x03], Buffer.from([unused, ...bytes]));
// keyCertSign | cRLSign, as Google attestation CAs use.
export const caKeyUsage = bits(1, 0x06);
export const signatureKeyUsage = bits(7, 0x80);

function certificate({ serial, issuer, subject, subjectKey, issuerKey, ca, pathLen, keyUsage, extensions = [] }) {
  const spki = subjectKey.export({ type: 'spki', format: 'der' });
  const constraints = ca ? [seq(oid('2.5.29.19'), bool(true), octets(seq(bool(true), ...(pathLen === undefined ? [] : [int(pathLen)]))))] : [];
  const usage = keyUsage ? [seq(oid('2.5.29.15'), bool(true), octets(keyUsage))] : [];
  const allExtensions = [...constraints, ...usage, ...extensions];
  const tbs = seq(explicit(0, int(2)), int(serial), ecdsaSha256, name(issuer),
    seq(time(new Date('2020-01-01T00:00:00Z')), time(new Date('2045-01-01T00:00:00Z'))), name(subject), spki,
    ...(allExtensions.length ? [explicit(3, seq(...allExtensions))] : []));
  const signature = sign('sha256', tbs, issuerKey);
  return seq(tbs, ecdsaSha256, tlv([0x03], Buffer.concat([Buffer.from([0]), signature])));
}

export function applicationId(packageNames, signingDigestsHex) {
  const names = Array.isArray(packageNames) ? packageNames : [packageNames];
  return seq(set(...names.map((name) => seq(octets(Buffer.from(name)), int(42)))),
    set(...signingDigestsHex.map((hex) => octets(Buffer.from(hex, 'hex')))));
}

// rootOfTrust: { locked, state } (verifiedBootState: 0 Verified, 1 SelfSigned, 2 Unverified, 3 Failed) or null to omit.
export function keyDescription({ challenge, securityLevel = 1, attestationVersion = 200, purposes = [2],
  algorithm = 3, curve = 1, origin = 0, packageName = 'co.twoweeks.memoedagent', signingDigests,
  rootOfTrust = { locked: true, state: 0 } }) {
  const software = seq(explicit(709, octets(applicationId(packageName, signingDigests))));
  const trust = rootOfTrust ? [explicit(704, seq(octets(Buffer.alloc(32, 7)), bool(rootOfTrust.locked),
    enumerated(rootOfTrust.state), octets(Buffer.alloc(32, 9))))] : [];
  const hardware = seq(explicit(1, set(...purposes.map(int))), explicit(2, int(algorithm)), explicit(3, int(256)),
    explicit(10, int(curve)), explicit(702, int(origin)), ...trust);
  return seq(int(attestationVersion), enumerated(securityLevel), int(attestationVersion), enumerated(securityLevel),
    octets(challenge), octets(Buffer.alloc(0)), software, hardware);
}

const attestationOid = '1.3.6.1.4.1.11129.2.1.17';

// options shape the CA side: { intermediateCa, intermediateKeyUsage, intermediatePathLen,
// extraIntermediate (a second CA below the first), intermediateExtension (attestation bytes on the CA) }.
export function createAttestationAuthority(label = 'Synthetic Attestation Root', options = {}) {
  const { intermediateCa = true, intermediateKeyUsage = caKeyUsage, intermediatePathLen, extraIntermediate = false,
    intermediateExtension } = options;
  const root = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const intermediate = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const lower = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rootDer = certificate({ serial: 1, issuer: label, subject: label, subjectKey: root.publicKey,
    issuerKey: root.privateKey, ca: true, keyUsage: caKeyUsage });
  const intermediateDer = certificate({ serial: 2, issuer: label, subject: 'Synthetic Batch', subjectKey: intermediate.publicKey,
    issuerKey: root.privateKey, ca: intermediateCa, pathLen: intermediatePathLen, keyUsage: intermediateKeyUsage,
    extensions: intermediateExtension ? [seq(oid(attestationOid), octets(intermediateExtension))] : [] });
  const lowerDer = extraIntermediate ? certificate({ serial: 4, issuer: 'Synthetic Batch', subject: 'Synthetic Lower',
    subjectKey: lower.publicKey, issuerKey: intermediate.privateKey, ca: true, keyUsage: caKeyUsage }) : null;
  return {
    rootPem: new X509Certificate(rootDer).toString(),
    // devicePublicKey: KeyObject or SPKI DER of the enrolled key.
    chain({ devicePublicKey, description, serial = 3, leafCa = false, duplicateExtension = false }) {
      const subjectKey = Buffer.isBuffer(devicePublicKey) || devicePublicKey instanceof Uint8Array
        ? createPublicKey({ key: Buffer.from(devicePublicKey), format: 'der', type: 'spki' }) : devicePublicKey;
      const extension = seq(oid(attestationOid), octets(description));
      const leaf = certificate({ serial, issuer: extraIntermediate ? 'Synthetic Lower' : 'Synthetic Batch',
        subject: 'Android Keystore Key', subjectKey, issuerKey: extraIntermediate ? lower.privateKey : intermediate.privateKey,
        ca: leafCa, extensions: duplicateExtension ? [extension, extension] : [extension] });
      return extraIntermediate ? [leaf, lowerDer, intermediateDer, rootDer] : [leaf, intermediateDer, rootDer];
    },
  };
}
