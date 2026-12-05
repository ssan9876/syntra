/**
 * The subset of BER (X.690) that LDAPv3 uses, and nothing more.
 *
 * LDAP restricts BER (RFC 4511 section 5.1): definite lengths only, and every
 * tag it defines fits in one octet. Anything outside that is refused here as
 * malformed rather than tolerated, so the decoder has one shape to get right.
 */

export class BerError extends Error {
  override readonly name = 'BerError';
}

/** Tag classes, as the top two bits of the identifier octet. */
export const UNIVERSAL = 0x00;
export const APPLICATION = 0x40;
export const CONTEXT = 0x80;
export const CONSTRUCTED = 0x20;

export const TAG_BOOLEAN = 0x01;
export const TAG_INTEGER = 0x02;
export const TAG_OCTET_STRING = 0x04;
export const TAG_NULL = 0x05;
export const TAG_ENUMERATED = 0x0a;
export const TAG_SEQUENCE = 0x30;
export const TAG_SET = 0x31;

/** One decoded TLV. `content` is a view into the input, not a copy. */
export interface BerElement {
  /** The whole identifier octet, class and constructed bit included. */
  tag: number;
  content: Buffer;
  /** Offset just past this element in the buffer it was read from. */
  end: number;
}

/**
 * Reads the length octets starting at `offset`.
 *
 * Returns null when the buffer ends before the length does, so a framer can
 * wait for more bytes. Throws for anything LDAP forbids: the indefinite form,
 * and a length that does not fit in four octets.
 */
function readLength(buf: Buffer, offset: number): { length: number; next: number } | null {
  if (offset >= buf.length) return null;
  const first = buf[offset]!;
  if (first < 0x80) return { length: first, next: offset + 1 };
  if (first === 0x80) throw new BerError('indefinite length');
  const count = first & 0x7f;
  if (count > 4) throw new BerError('length too long');
  if (offset + 1 + count > buf.length) return null;
  let length = 0;
  for (let i = 0; i < count; i += 1) length = length * 256 + buf[offset + 1 + i]!;
  return { length, next: offset + 1 + count };
}

function checkTag(tag: number): void {
  if ((tag & 0x1f) === 0x1f) throw new BerError('multi-octet tag');
}

/**
 * How many bytes the first element in `buf` occupies, or null when it is not
 * all there yet.
 *
 * The framer's only question. It checks the length against `maxLength` before
 * the content arrives, so an oversized message is refused on its header
 * rather than after it has been buffered.
 */
export function elementSize(buf: Buffer, maxLength: number): number | null {
  if (buf.length === 0) return null;
  checkTag(buf[0]!);
  const len = readLength(buf, 1);
  if (!len) return null;
  const total = len.next + len.length;
  if (total > maxLength) throw new BerError(`message of ${total} bytes exceeds ${maxLength}`);
  return total <= buf.length ? total : null;
}

/** Reads one complete element at `offset`. Throws if it is truncated. */
export function readElement(buf: Buffer, offset = 0): BerElement {
  if (offset >= buf.length) throw new BerError('truncated element');
  const tag = buf[offset]!;
  checkTag(tag);
  const len = readLength(buf, offset + 1);
  if (!len) throw new BerError('truncated length');
  const end = len.next + len.length;
  if (end > buf.length) throw new BerError('truncated content');
  return { tag, content: buf.subarray(len.next, end), end };
}

/** Every element inside a constructed one, in order. */
export function readChildren(el: BerElement, max = Number.POSITIVE_INFINITY): BerElement[] {
  if ((el.tag & CONSTRUCTED) === 0) throw new BerError('expected a constructed element');
  const children: BerElement[] = [];
  let offset = 0;
  while (offset < el.content.length) {
    if (children.length >= max) throw new BerError('too many elements');
    const child = readElement(el.content, offset);
    children.push(child);
    offset = child.end;
  }
  return children;
}

export function expectTag(el: BerElement | undefined, tag: number, what: string): BerElement {
  if (!el) throw new BerError(`missing ${what}`);
  if (el.tag !== tag) throw new BerError(`unexpected tag 0x${el.tag.toString(16)} for ${what}`);
  return el;
}

/**
 * A signed integer of at most four octets. LDAP's integers are bounded by
 * maxInt (2^31 - 1), so a longer encoding is malformed for this protocol.
 */
export function decodeInteger(el: BerElement): number {
  const c = el.content;
  if (c.length === 0 || c.length > 4) throw new BerError('bad integer length');
  let unsigned = 0;
  for (const byte of c) unsigned = unsigned * 256 + byte;
  // Two's complement over the content length.
  return c[0]! & 0x80 ? unsigned - 2 ** (8 * c.length) : unsigned;
}

export function decodeBoolean(el: BerElement): boolean {
  if (el.content.length !== 1) throw new BerError('bad boolean length');
  return el.content[0] !== 0;
}

export function decodeString(el: BerElement): string {
  return el.content.toString('utf8');
}

// ---------------------------------------------------------------- encoding

function encodeLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  let n = length;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

export function tlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content]);
}

export function constructed(tag: number, children: Buffer[]): Buffer {
  return tlv(tag, Buffer.concat(children));
}

export function encodeInteger(value: number, tag = TAG_INTEGER): Buffer {
  if (!Number.isInteger(value) || value < -(2 ** 31) || value > 2 ** 31 - 1) {
    throw new BerError('integer out of range');
  }
  const bytes: number[] = [];
  let n = value;
  for (;;) {
    bytes.unshift(n & 0xff);
    n >>= 8;
    // Stop once the remaining value is pure sign extension of what we have.
    if ((n === 0 && (bytes[0]! & 0x80) === 0) || (n === -1 && (bytes[0]! & 0x80) !== 0)) break;
  }
  return tlv(tag, Buffer.from(bytes));
}

export function encodeEnumerated(value: number): Buffer {
  return encodeInteger(value, TAG_ENUMERATED);
}

export function encodeBoolean(value: boolean, tag = TAG_BOOLEAN): Buffer {
  return tlv(tag, Buffer.from([value ? 0xff : 0x00]));
}

export function encodeString(value: string | Buffer, tag = TAG_OCTET_STRING): Buffer {
  return tlv(tag, typeof value === 'string' ? Buffer.from(value, 'utf8') : value);
}
