// Minimal strict DER reader for X.509 extensions. Definite lengths only,
// tag numbers up to 2^21, and every read is bounds-checked against its parent.

function invalid() {
  return Object.assign(new Error('invalid_der'), { code: 'invalid_der' });
}

export function readTlv(bytes, offset = 0, end = bytes.length) {
  if (offset + 2 > end) throw invalid();
  const first = bytes[offset];
  let cursor = offset + 1;
  let tagNumber = first & 0x1f;
  if (tagNumber === 0x1f) {
    tagNumber = 0;
    for (let count = 0; ; count++) {
      if (cursor >= end || count === 3) throw invalid();
      const part = bytes[cursor++];
      if (count === 0 && part === 0x80) throw invalid();
      tagNumber = (tagNumber << 7) | (part & 0x7f);
      if ((part & 0x80) === 0) break;
    }
    if (tagNumber < 0x1f) throw invalid();
  }
  if (cursor >= end) throw invalid();
  let length = bytes[cursor++];
  if (length & 0x80) {
    const size = length & 0x7f;
    if (size === 0 || size > 4 || cursor + size > end) throw invalid();
    length = 0;
    for (let index = 0; index < size; index++) length = length * 256 + bytes[cursor++];
    if (length < 0x80 || (size > 1 && length < 2 ** (8 * (size - 1)))) throw invalid();
  }
  const start = cursor;
  if (start + length > end) throw invalid();
  return {
    tagClass: first >> 6, constructed: (first & 0x20) !== 0, tagNumber,
    offset, start, end: start + length, length,
  };
}

export function children(bytes, parent) {
  if (!parent.constructed) throw invalid();
  const items = [];
  let cursor = parent.start;
  while (cursor < parent.end) {
    const item = readTlv(bytes, cursor, parent.end);
    items.push(item);
    cursor = item.end;
  }
  return items;
}

export function value(bytes, tlv) {
  return bytes.subarray(tlv.start, tlv.end);
}

export function expect(tlv, tagClass, tagNumber, constructed) {
  if (tlv?.tagClass !== tagClass || tlv.tagNumber !== tagNumber || tlv.constructed !== constructed) throw invalid();
  return tlv;
}

// Universal tags used by the attestation schema.
export const tags = Object.freeze({ boolean: 1, integer: 2, octetString: 4, oid: 6, enumerated: 10, sequence: 16, set: 17 });

export function readSmallInteger(bytes, tlv) {
  if (tlv.tagClass !== 0 || ![tags.integer, tags.enumerated].includes(tlv.tagNumber) || tlv.constructed
    || tlv.length === 0 || tlv.length > 7) throw invalid();
  const raw = value(bytes, tlv);
  if (raw[0] & 0x80) throw invalid();
  if (raw.length > 1 && raw[0] === 0 && (raw[1] & 0x80) === 0) throw invalid();
  let result = 0;
  for (const byte of raw) result = result * 256 + byte;
  if (!Number.isSafeInteger(result)) throw invalid();
  return result;
}

export function sequence(bytes, tlv) {
  return children(bytes, expect(tlv, 0, tags.sequence, true));
}

export function readBoolean(bytes, tlv) {
  if (tlv.tagClass !== 0 || tlv.tagNumber !== tags.boolean || tlv.constructed || tlv.length !== 1) throw invalid();
  const flag = bytes[tlv.start];
  if (flag !== 0 && flag !== 0xff) throw invalid();
  return flag === 0xff;
}
