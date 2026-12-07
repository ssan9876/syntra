/**
 * Address ranges for RADIUS clients: an address (`192.0.2.10`, `2001:db8::1`)
 * or a CIDR block (`192.0.2.0/24`). A bare address is its own /32 or /128.
 */
import net from 'node:net';

export interface Cidr {
  family: 4 | 6;
  /** 4 or 16 octets, host bits zero. */
  bytes: Buffer;
  prefix: number;
  /** Canonical text: `192.0.2.0/24`, `2001:db8::/32`, `192.0.2.10/32`. */
  text: string;
}

function ipv4Bytes(text: string): Buffer | null {
  if (net.isIPv4(text) === false) return null;
  return Buffer.from(text.split('.').map(Number));
}

function ipv6Bytes(text: string): Buffer | null {
  if (!net.isIPv6(text)) return null;
  let head = text;
  let tail: number[] = [];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const b = ipv4Bytes(v4[1]!);
    if (!b) return null;
    tail = [(b[0]! << 8) | b[1]!, (b[2]! << 8) | b[3]!];
    head = text.slice(0, -v4[1]!.length);
    if (head.endsWith(':') && !head.endsWith('::')) head = head.slice(0, -1);
  }
  const [left, right] = head.includes('::') ? head.split('::') : [head, null];
  const parse = (s: string | undefined | null) => (s ? s.split(':').filter((p) => p !== '').map((p) => parseInt(p, 16)) : []);
  const l = parse(left);
  const r = [...parse(right), ...tail];
  const groups = right === null && !head.includes('::') ? [...l, ...tail] : [...l, ...new Array<number>(8 - l.length - r.length).fill(0), ...r];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(g, i * 2));
  return out;
}

function ipv6Text(bytes: Buffer): string {
  const groups = Array.from({ length: 8 }, (_, i) => bytes.readUInt16BE(i * 2));
  // The longest run of two or more zero groups becomes `::`.
  let best = { start: -1, len: 0 };
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > best.len && j - i >= 2) best = { start: i, len: j - i };
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best.start < 0) return hex.join(':');
  return `${hex.slice(0, best.start).join(':')}::${hex.slice(best.start + best.len).join(':')}`;
}

function mask(bytes: Buffer, prefix: number): Buffer {
  const out = Buffer.from(bytes);
  for (let i = 0; i < out.length; i++) {
    const bits = Math.max(0, Math.min(8, prefix - i * 8));
    out[i] = out[i]! & ((0xff << (8 - bits)) & 0xff);
  }
  return out;
}

/** Parses an address or CIDR block. Null when it is neither, or when host bits are set. */
export function parseCidr(input: string): Cidr | null {
  const text = input.trim();
  const slash = text.indexOf('/');
  const addressText = slash < 0 ? text : text.slice(0, slash);
  const bytes = ipv4Bytes(addressText) ?? ipv6Bytes(addressText);
  if (!bytes) return null;
  const family: 4 | 6 = bytes.length === 4 ? 4 : 6;
  const max = family === 4 ? 32 : 128;
  let prefix = max;
  if (slash >= 0) {
    const raw = text.slice(slash + 1);
    if (!/^\d{1,3}$/.test(raw)) return null;
    prefix = Number(raw);
    if (prefix > max) return null;
  }
  const masked = mask(bytes, prefix);
  if (!masked.equals(bytes)) return null;
  const addr = family === 4 ? [...masked].join('.') : ipv6Text(masked);
  return { family, bytes: masked, prefix, text: `${addr}/${prefix}` };
}

/** Whether `address` (IPv4, IPv6, or IPv4-mapped IPv6) is inside `cidr`. */
export function cidrContains(cidr: Cidr, address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  const text = mapped ? mapped[1]! : address;
  const bytes = ipv4Bytes(text) ?? ipv6Bytes(text);
  if (!bytes || bytes.length !== cidr.bytes.length) return false;
  return mask(bytes, cidr.prefix).equals(cidr.bytes);
}
