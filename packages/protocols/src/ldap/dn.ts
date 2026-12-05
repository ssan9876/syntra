/**
 * Distinguished names (RFC 4514): parsing, escaping and the one comparison
 * the directory needs, which is case-insensitive on both types and values.
 *
 * Every attribute this directory serves in a DN (dc, ou, uid, cn) has a
 * case-ignoring equality rule, so normalising values to lower case is the
 * honest comparison rather than a shortcut.
 */

export class DnError extends Error {
  override readonly name = 'DnError';
}

export interface Ava {
  /** Lower case. */
  type: string;
  /** Unescaped, as written. */
  value: string;
}

/** One RDN is one or more AVAs joined by `+`. */
export type Rdn = Ava[];

const MAX_DN_LENGTH = 4096;
const SPECIAL = new Set([',', '+', '"', '\\', '<', '>', ';', '=', '#', ' ']);

function isHex(ch: string | undefined): boolean {
  return ch !== undefined && /^[0-9a-fA-F]$/.test(ch);
}

/**
 * Parses a DN string into RDNs, most specific first. An empty string is the
 * empty DN, which names the root DSE.
 */
export function parseDn(input: string): Rdn[] {
  if (input.length > MAX_DN_LENGTH) throw new DnError('DN too long');
  const rdns: Rdn[] = [];
  if (input.trim() === '') return rdns;

  let i = 0;
  const n = input.length;
  const skipSpaces = () => {
    while (i < n && input[i] === ' ') i += 1;
  };

  let rdn: Rdn = [];
  for (;;) {
    skipSpaces();
    // Attribute type.
    const typeStart = i;
    while (i < n && /[A-Za-z0-9.-]/.test(input[i]!)) i += 1;
    const type = input.slice(typeStart, i);
    if (!/^([A-Za-z][A-Za-z0-9-]*|[0-9]+(\.[0-9]+)*)$/.test(type)) {
      throw new DnError('invalid attribute type');
    }
    skipSpaces();
    if (input[i] !== '=') throw new DnError('expected =');
    i += 1;
    skipSpaces();

    // Attribute value.
    let value: string;
    if (input[i] === '#') {
      i += 1;
      const start = i;
      while (i < n && isHex(input[i])) i += 1;
      const hex = input.slice(start, i);
      if (hex.length === 0 || hex.length % 2 !== 0) throw new DnError('invalid hex value');
      value = Buffer.from(hex, 'hex').toString('utf8');
    } else {
      const bytes: number[] = [];
      // Trailing unescaped spaces are not part of the value.
      let lastSignificant = 0;
      while (i < n && input[i] !== ',' && input[i] !== '+' && input[i] !== ';') {
        const ch = input[i]!;
        if (ch === '\\') {
          const next = input[i + 1];
          if (isHex(next) && isHex(input[i + 2])) {
            bytes.push(parseInt(input.slice(i + 1, i + 3), 16));
            i += 3;
          } else if (next !== undefined && (SPECIAL.has(next) || next === '=')) {
            bytes.push(...Buffer.from(next, 'utf8'));
            i += 2;
          } else {
            throw new DnError('invalid escape');
          }
          lastSignificant = bytes.length;
          continue;
        }
        if (ch === '"' || ch === '<' || ch === '>') {
          throw new DnError(`unescaped ${ch}`);
        }
        bytes.push(...Buffer.from(ch, 'utf8'));
        if (ch !== ' ') lastSignificant = bytes.length;
        i += 1;
      }
      value = Buffer.from(bytes.slice(0, lastSignificant)).toString('utf8');
    }

    rdn.push({ type: type.toLowerCase(), value });
    if (i >= n) {
      rdns.push(rdn);
      break;
    }
    const sep = input[i];
    i += 1;
    if (sep === '+') continue;
    rdns.push(rdn);
    rdn = [];
    if (i >= n) throw new DnError('trailing separator');
  }
  return rdns;
}

/** Escapes one attribute value for use in a DN string. */
export function escapeDnValue(value: string): string {
  let out = '';
  for (let k = 0; k < value.length; k += 1) {
    const ch = value[k]!;
    const leading = k === 0 && (ch === ' ' || ch === '#');
    const trailing = k === value.length - 1 && ch === ' ';
    if (leading || trailing || [',', '+', '"', '\\', '<', '>', ';', '='].includes(ch)) {
      out += `\\${ch}`;
    } else if (ch.charCodeAt(0) < 0x20) {
      out += `\\${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

export function formatDn(rdns: Rdn[]): string {
  return rdns
    .map((rdn) => rdn.map((ava) => `${ava.type}=${escapeDnValue(ava.value)}`).join('+'))
    .join(',');
}

/** Lower-cased, multi-valued RDNs sorted, re-escaped. Equal DNs compare equal. */
export function normalizeRdns(rdns: Rdn[]): Rdn[] {
  return rdns.map((rdn) =>
    rdn
      .map((ava) => ({ type: ava.type.toLowerCase(), value: ava.value.toLowerCase() }))
      .sort((a, b) => (a.type === b.type ? a.value.localeCompare(b.value) : a.type.localeCompare(b.type))),
  );
}

export function normalizeDn(dn: string): string {
  return formatDn(normalizeRdns(parseDn(dn)));
}

/** The normalised DN, or null when it does not parse. */
export function tryNormalizeDn(dn: string): string | null {
  try {
    return normalizeDn(dn);
  } catch {
    return null;
  }
}

function rdnKey(rdn: Rdn): string {
  return formatDn([rdn]);
}

/**
 * How many RDNs `dn` has below `base`, or -1 when it is not `base` or below
 * it. Compared RDN by RDN on parsed names, never as a string suffix: an
 * escaped comma inside a value would otherwise let `uid=a\,dc=acme,dc=x`
 * pass as a child of `dc=acme,dc=x`. Both inputs must be normalised.
 */
export function depthBelow(dn: Rdn[], base: Rdn[]): number {
  if (base.length > dn.length) return -1;
  const offset = dn.length - base.length;
  for (let k = 0; k < base.length; k += 1) {
    if (rdnKey(dn[offset + k]!) !== rdnKey(base[k]!)) return -1;
  }
  return offset;
}

export function isWithin(dn: Rdn[], base: Rdn[]): boolean {
  return depthBelow(dn, base) >= 0;
}
