/**
 * The MIT keytab file format, version 0x502 (what `ktpass`, `ktutil` and
 * `samba-tool domain exportkeytab` write). Version 0x501 is native-endian and
 * has not been produced by anything current in twenty years; it is refused.
 *
 * Layout, big-endian throughout:
 *   uint16 version (0x0502)
 *   entries: int32 size, then `size` bytes (a negative size is a hole)
 *     uint16 component count (realm not included)
 *     counted string realm, then each component (uint16 length + bytes)
 *     uint32 name type
 *     uint32 timestamp
 *     uint8  kvno
 *     uint16 enctype, counted string key
 *     uint32 kvno, optional, overriding the 8-bit one when present and not 0
 */
import { etypeName, isAesEtype, keyLength, type AesEtype } from './crypto.js';

export const MAX_KEYTAB_BYTES = 64 * 1024;
const MAX_ENTRIES = 256;
const MAX_STRING = 1024;

export class KeytabError extends Error {
  override readonly name = 'KeytabError';
}

export interface KeytabEntry {
  /** `HTTP/sso.example.com`, the components joined with `/`. */
  principal: string;
  realm: string;
  nameType: number;
  kvno: number;
  etype: number;
  key: Buffer;
  timestamp: Date;
}

export interface KeytabKey {
  principal: string;
  realm: string;
  kvno: number;
  etype: AesEtype;
  key: Buffer;
}

export interface ParsedKeytab {
  /** AES keys only, which is all Syntra keeps. */
  keys: KeytabKey[];
  /** Entries left out, by principal, kvno and enctype name, for the console. */
  skipped: Array<{ principal: string; realm: string; kvno: number; etype: string }>;
}

class Reader {
  private offset = 0;
  constructor(private readonly buf: Buffer) {}
  get remaining() {
    return this.buf.length - this.offset;
  }
  need(n: number) {
    if (n < 0 || this.offset + n > this.buf.length) throw new KeytabError('Keytab entry is truncated.');
  }
  u8() {
    this.need(1);
    return this.buf[this.offset++]!;
  }
  u16() {
    this.need(2);
    const v = this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  i32() {
    this.need(4);
    const v = this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }
  bytes(n: number) {
    this.need(n);
    const v = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return v;
  }
  counted() {
    const n = this.u16();
    if (n > MAX_STRING) throw new KeytabError('Keytab string too long.');
    return this.bytes(n);
  }
  skip(n: number) {
    this.need(n);
    this.offset += n;
  }
}

function text(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new KeytabError('Keytab principal is not UTF-8.');
  }
}

function parseEntry(buf: Buffer): KeytabEntry {
  const r = new Reader(buf);
  const count = r.u16();
  if (count === 0 || count > 8) throw new KeytabError('Keytab principal has no name.');
  const realm = text(r.counted());
  const components: string[] = [];
  for (let i = 0; i < count; i += 1) components.push(text(r.counted()));
  const nameType = r.u32();
  const timestamp = new Date(r.u32() * 1000);
  let kvno = r.u8();
  const etype = r.u16();
  const keyLen = r.u16();
  if (keyLen > 64) throw new KeytabError('Keytab key too long.');
  const key = Buffer.from(r.bytes(keyLen));
  if (r.remaining >= 4) {
    const wide = r.u32();
    if (wide !== 0) kvno = wide;
  }
  return { principal: components.join('/'), realm, nameType, kvno, etype, key, timestamp };
}

/** Every entry in a keytab, any enctype. Throws `KeytabError` on anything malformed. */
export function readKeytab(file: Buffer): KeytabEntry[] {
  if (file.length > MAX_KEYTAB_BYTES) throw new KeytabError('Keytab is larger than 64 KiB.');
  const r = new Reader(file);
  if (file.length < 2) throw new KeytabError('Not a keytab file.');
  const version = r.u16();
  if (version === 0x0501) throw new KeytabError('Keytab version 1 is not supported.');
  if (version !== 0x0502) throw new KeytabError('Not a keytab file.');
  const entries: KeytabEntry[] = [];
  let slots = 0;
  while (r.remaining > 0) {
    // A trailing run shorter than a size field is padding some writers leave.
    if (r.remaining < 4) break;
    const size = r.i32();
    if (size === 0) break;
    if ((slots += 1) > MAX_ENTRIES) throw new KeytabError('Keytab has too many entries.');
    if (size < 0) {
      r.skip(-size);
      continue;
    }
    entries.push(parseEntry(r.bytes(size)));
  }
  return entries;
}

/** The keytab's AES keys, and a list of what was left out. */
export function parseKeytab(file: Buffer): ParsedKeytab {
  const keys: KeytabKey[] = [];
  const skipped: ParsedKeytab['skipped'] = [];
  for (const entry of readKeytab(file)) {
    if (isAesEtype(entry.etype) && entry.key.length === keyLength(entry.etype)) {
      keys.push({
        principal: entry.principal,
        realm: entry.realm,
        kvno: entry.kvno,
        etype: entry.etype,
        key: entry.key,
      });
    } else {
      skipped.push({
        principal: entry.principal,
        realm: entry.realm,
        kvno: entry.kvno,
        etype: etypeName(entry.etype),
      });
    }
  }
  return { keys, skipped };
}

/** Writes a keytab, for tests. */
export function writeKeytab(
  entries: Array<{ principal: string; realm: string; kvno: number; etype: number; key: Buffer; nameType?: number }>,
): Buffer {
  const counted = (b: Buffer) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length);
    return Buffer.concat([len, b]);
  };
  const parts: Buffer[] = [Buffer.from([0x05, 0x02])];
  for (const e of entries) {
    const components = e.principal.split('/');
    const head = Buffer.alloc(2);
    head.writeUInt16BE(components.length);
    const tail = Buffer.alloc(4 + 4 + 1 + 2);
    tail.writeUInt32BE(e.nameType ?? 1, 0);
    tail.writeUInt32BE(0, 4);
    tail.writeUInt8(e.kvno & 0xff, 8);
    tail.writeUInt16BE(e.etype, 9);
    const kvno32 = Buffer.alloc(4);
    kvno32.writeUInt32BE(e.kvno);
    const body = Buffer.concat([
      head,
      counted(Buffer.from(e.realm)),
      ...components.map((c) => counted(Buffer.from(c))),
      tail,
      counted(e.key),
      kvno32,
    ]);
    const size = Buffer.alloc(4);
    size.writeInt32BE(body.length);
    parts.push(size, body);
  }
  return Buffer.concat(parts);
}
