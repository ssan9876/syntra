/**
 * The DER (X.690) that Kerberos messages use, on top of the LDAP package's
 * TLV reader.
 *
 * Every Kerberos tag in RFC 4120 fits in one identifier octet, and DER means
 * definite lengths only, so `ldap/ber.ts` reads them as they are. What is
 * added here are Kerberos's own primitive types and the strictness DER asks
 * for: context-tagged fields in ascending order, no unknown fields, no
 * duplicates, every string and list bounded.
 */
import {
  BerError,
  CONSTRUCTED,
  CONTEXT,
  constructed,
  decodeInteger,
  encodeInteger,
  readChildren,
  readElement,
  tlv,
  type BerElement,
} from '../ldap/ber.js';

export { BerError, constructed, encodeInteger, readElement, tlv, type BerElement };

export const TAG_INTEGER = 0x02;
export const TAG_BIT_STRING = 0x03;
export const TAG_OCTET_STRING = 0x04;
export const TAG_OID = 0x06;
export const TAG_ENUMERATED = 0x0a;
export const TAG_SEQUENCE = 0x30;
export const TAG_GENERALIZED_TIME = 0x18;
export const TAG_GENERAL_STRING = 0x1b;

/** `[APPLICATION n]` constructed. */
export const application = (n: number) => 0x60 | n;
/** `[n]` constructed context tag (Kerberos's tags are all EXPLICIT). */
export const context = (n: number) => CONTEXT | CONSTRUCTED | n;

/** Longest name component, realm or string this parser accepts. */
export const MAX_STRING = 1024;
/** Most components in a principal name. `HTTP/host` is two. */
export const MAX_NAME_COMPONENTS = 8;

export function want(el: BerElement | undefined, tag: number, what: string): BerElement {
  if (!el) throw new BerError(`missing ${what}`);
  if (el.tag !== tag) throw new BerError(`unexpected tag 0x${el.tag.toString(16)} for ${what}`);
  return el;
}

/** The single element that makes up the whole of `buf`, refusing trailing bytes. */
export function readWhole(buf: Buffer, tag: number, what: string): BerElement {
  const el = readElement(buf, 0);
  if (el.end !== buf.length) throw new BerError(`trailing bytes after ${what}`);
  return want(el, tag, what);
}

/**
 * The fields of a SEQUENCE whose members are `[n] EXPLICIT`, by tag number.
 *
 * Refuses a field number outside `allowed`, a duplicate, and fields out of
 * order (DER encodes them in definition order), and requires every explicit
 * wrapper to hold exactly one element.
 */
export function fields(
  seq: BerElement,
  allowed: number,
  what: string,
): Map<number, BerElement> {
  if (seq.tag !== TAG_SEQUENCE) throw new BerError(`${what} is not a SEQUENCE`);
  const out = new Map<number, BerElement>();
  let last = -1;
  for (const child of readChildren(seq, 16)) {
    if ((child.tag & 0xe0) !== (CONTEXT | CONSTRUCTED)) {
      throw new BerError(`${what}: unexpected tag 0x${child.tag.toString(16)}`);
    }
    const n = child.tag & 0x1f;
    if (n >= allowed) throw new BerError(`${what}: unknown field [${n}]`);
    if (n <= last) throw new BerError(`${what}: field [${n}] out of order`);
    last = n;
    const inner = readElement(child.content, 0);
    if (inner.end !== child.content.length) throw new BerError(`${what}: field [${n}] has trailing bytes`);
    out.set(n, inner);
  }
  return out;
}

export function required(map: Map<number, BerElement>, n: number, what: string): BerElement {
  const el = map.get(n);
  if (!el) throw new BerError(`missing ${what}`);
  return el;
}

export function int32(el: BerElement, what: string): number {
  want(el, TAG_INTEGER, what);
  return decodeInteger(el);
}

/** A UInt32: up to five content octets, the first of them a zero. */
export function uint32(el: BerElement, what: string): number {
  want(el, TAG_INTEGER, what);
  const c = el.content;
  if (c.length === 0 || c.length > 5) throw new BerError(`${what}: bad integer length`);
  if (c[0]! & 0x80) throw new BerError(`${what}: negative`);
  if (c.length === 5 && c[0] !== 0) throw new BerError(`${what}: out of range`);
  let value = 0;
  for (const byte of c) value = value * 256 + byte;
  return value;
}

/**
 * A KerberosString. RFC 4120 says IA5; Windows puts UTF-8 in it for names
 * outside ASCII, so UTF-8 is accepted, but only well-formed UTF-8 with no
 * control characters, and bounded.
 */
export function kerberosString(el: BerElement, what: string): string {
  want(el, TAG_GENERAL_STRING, what);
  if (el.content.length > MAX_STRING) throw new BerError(`${what}: too long`);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(el.content);
  } catch {
    throw new BerError(`${what}: not UTF-8`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) throw new BerError(`${what}: control character`);
  return text;
}

export function octets(el: BerElement, what: string, max = 64 * 1024): Buffer {
  want(el, TAG_OCTET_STRING, what);
  if (el.content.length > max) throw new BerError(`${what}: too long`);
  return el.content;
}

/** KerberosTime: GeneralizedTime with no fraction, `YYYYMMDDHHMMSSZ`. */
export function kerberosTime(el: BerElement, what: string): Date {
  want(el, TAG_GENERALIZED_TIME, what);
  const text = el.content.toString('ascii');
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(text);
  if (!m) throw new BerError(`${what}: not a KerberosTime`);
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    date.getUTCFullYear() !== y ||
    date.getUTCMonth() !== mo - 1 ||
    date.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59
  ) {
    throw new BerError(`${what}: not a calendar time`);
  }
  return date;
}

/** Whether bit `n` (bit 0 the most significant of the first octet) is set. */
export function flagSet(bits: Buffer, n: number): boolean {
  const index = n >>> 3;
  if (index >= bits.length) return false;
  return (bits[index]! & (0x80 >>> (n & 7))) !== 0;
}

/** A KerberosFlags BIT STRING, returned as the bit octets after the unused-bits octet. */
export function bitString(el: BerElement, what: string): Buffer {
  want(el, TAG_BIT_STRING, what);
  if (el.content.length < 1 || el.content.length > 9) throw new BerError(`${what}: bad length`);
  if (el.content[0]! > 7) throw new BerError(`${what}: bad unused-bits count`);
  return el.content.subarray(1);
}

export interface PrincipalName {
  nameType: number;
  components: string[];
}

export function principalName(el: BerElement, what: string): PrincipalName {
  const f = fields(el, 2, what);
  const nameType = int32(required(f, 0, `${what} name-type`), `${what} name-type`);
  const list = want(required(f, 1, `${what} name-string`), TAG_SEQUENCE, `${what} name-string`);
  const components = readChildren(list, MAX_NAME_COMPONENTS).map((c) =>
    kerberosString(c, `${what} component`),
  );
  if (components.length === 0) throw new BerError(`${what}: empty name`);
  return { nameType, components };
}

export interface EncryptedData {
  etype: number;
  kvno: number | null;
  cipher: Buffer;
}

export function encryptedData(el: BerElement, what: string): EncryptedData {
  const f = fields(el, 3, what);
  const kvnoEl = f.get(1);
  return {
    etype: int32(required(f, 0, `${what} etype`), `${what} etype`),
    kvno: kvnoEl ? uint32(kvnoEl, `${what} kvno`) : null,
    cipher: octets(required(f, 2, `${what} cipher`), `${what} cipher`),
  };
}

export interface EncryptionKey {
  keytype: number;
  keyvalue: Buffer;
}

export function encryptionKey(el: BerElement, what: string): EncryptionKey {
  const f = fields(el, 2, what);
  return {
    keytype: int32(required(f, 0, `${what} keytype`), `${what} keytype`),
    keyvalue: octets(required(f, 1, `${what} keyvalue`), `${what} keyvalue`, 64),
  };
}

export interface Checksum {
  cksumtype: number;
  checksum: Buffer;
}

export function checksum(el: BerElement, what: string): Checksum {
  const f = fields(el, 2, what);
  return {
    cksumtype: int32(required(f, 0, `${what} cksumtype`), `${what} cksumtype`),
    checksum: octets(required(f, 1, `${what} checksum`), `${what} checksum`),
  };
}

// ---------------------------------------------------------------- encoding

export function seq(entries: Array<[number, Buffer] | null>): Buffer {
  return constructed(
    TAG_SEQUENCE,
    entries
      .filter((e): e is [number, Buffer] => e !== null)
      .map(([n, value]) => tlv(context(n), value)),
  );
}

export const encodeUInt32 = (value: number): Buffer => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new BerError('uint32 out of range');
  const bytes: number[] = [];
  let n = value;
  do {
    bytes.unshift(n % 256);
    n = Math.floor(n / 256);
  } while (n > 0);
  if (bytes[0]! & 0x80) bytes.unshift(0);
  return tlv(TAG_INTEGER, Buffer.from(bytes));
};

export const encodeKerberosString = (value: string): Buffer =>
  tlv(TAG_GENERAL_STRING, Buffer.from(value, 'utf8'));

export const encodeOctets = (value: Buffer): Buffer => tlv(TAG_OCTET_STRING, value);

export function encodeKerberosTime(date: Date): Buffer {
  const iso = date.toISOString(); // 2026-12-06T17:58:59.123Z
  const text = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return tlv(TAG_GENERALIZED_TIME, Buffer.from(text, 'ascii'));
}

/** A 32-bit KerberosFlags value with the given bit numbers set. */
export function encodeFlags(bitsSet: number[]): Buffer {
  const bits = Buffer.alloc(4);
  for (const n of bitsSet) bits[n >>> 3]! |= 0x80 >>> (n & 7);
  return tlv(TAG_BIT_STRING, Buffer.concat([Buffer.from([0]), bits]));
}

export const encodePrincipalName = (name: PrincipalName): Buffer =>
  seq([
    [0, encodeInteger(name.nameType)],
    [1, constructed(TAG_SEQUENCE, name.components.map(encodeKerberosString))],
  ]);

export const encodeEncryptedData = (data: EncryptedData): Buffer =>
  seq([
    [0, encodeInteger(data.etype)],
    data.kvno === null ? null : [1, encodeUInt32(data.kvno)],
    [2, encodeOctets(data.cipher)],
  ]);

export const encodeEncryptionKey = (key: EncryptionKey): Buffer =>
  seq([
    [0, encodeInteger(key.keytype)],
    [1, encodeOctets(key.keyvalue)],
  ]);
