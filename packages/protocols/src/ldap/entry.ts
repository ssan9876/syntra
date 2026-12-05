/**
 * Directory entries, filter evaluation and attribute selection.
 *
 * Filters evaluate to TRUE, FALSE or UNDEFINED (RFC 4511 section 4.5.1.7):
 * a filter this server does not implement (extensibleMatch) is UNDEFINED,
 * and an entry is returned only when the whole filter is TRUE.
 *
 * Ordering (`>=`, `<=`) compares prepared values, so case-insensitively for
 * the case-ignoring attributes this directory serves, and timestamps
 * (`createTimestamp`, `modifyTimestamp`) as generalized time. Attributes with
 * no ordering rule, the DN-valued ones, evaluate to UNDEFINED.
 */
import { normalizeDn, tryNormalizeDn } from './dn.js';
import type { EntryOut, Filter } from './protocol.js';

export interface DirectoryEntry {
  dn: string;
  /** User attributes, in the case they are returned in. */
  attributes: Record<string, string[]>;
  /** Operational attributes: returned only when named or with `+`. */
  operational?: Record<string, string[]>;
}

/** Attributes whose values are DNs, compared as DNs rather than as text. */
const DN_VALUED = new Set(['member', 'memberof', 'uniquemember', 'namingcontexts', 'entrydn']);

/** Generalized-time attributes, ordered as instants. */
const TIMESTAMPS = new Set(['createtimestamp', 'modifytimestamp']);

/**
 * Generalized time (RFC 4517 3.3.13) as epoch milliseconds, or null:
 * `YYYYMMDDHH[MM[SS]][.fff](Z|+hhmm|-hhmm)`.
 */
export function parseGeneralizedTime(value: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})?(\d{2})?(?:[.,](\d{1,6}))?(Z|[+-]\d{2}(?:\d{2})?)$/.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi = '00', s = '00', frac = '0', zone] = m;
  const ms = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi, +s, Math.round(Number(`0.${frac}`) * 1000));
  if (Number.isNaN(ms) || +mo! < 1 || +mo! > 12 || +d! < 1 || +d! > 31 || +h! > 23 || +mi > 59 || +s > 60) return null;
  if (zone === 'Z') return ms;
  const sign = zone!.startsWith('-') ? -1 : 1;
  const offset = (Number(zone!.slice(1, 3)) * 60 + Number(zone!.slice(3, 5) || '0')) * 60_000;
  return ms - sign * offset;
}

type Tri = 'true' | 'false' | 'undefined';

/** caseIgnoreMatch's preparation: trimmed, inner runs of spaces folded, lower case. */
function prepare(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function prepareFor(attribute: string, value: string): string {
  if (DN_VALUED.has(attribute)) return tryNormalizeDn(value) ?? prepare(value);
  return prepare(value);
}

/** An entry with lower-cased attribute names and prepared values, for matching. */
export interface PreparedEntry {
  source: DirectoryEntry;
  values: Map<string, string[]>;
}

export function prepareEntry(entry: DirectoryEntry): PreparedEntry {
  const values = new Map<string, string[]>();
  const add = (attrs: Record<string, string[]> | undefined) => {
    for (const [name, vals] of Object.entries(attrs ?? {})) {
      const key = name.toLowerCase();
      values.set(key, [...(values.get(key) ?? []), ...vals.map((v) => prepareFor(key, v))]);
    }
  };
  add(entry.attributes);
  add(entry.operational);
  return { source: entry, values };
}

/**
 * Attribute descriptions may carry options (`cn;lang-en`); this directory has
 * none, so the options are dropped and the base name is what is matched.
 */
function baseName(attribute: string): string {
  return attribute.split(';')[0]!.toLowerCase();
}

function evaluate(filter: Filter, entry: PreparedEntry): Tri {
  switch (filter.type) {
    case 'and': {
      let result: Tri = 'true';
      for (const f of filter.filters) {
        const r = evaluate(f, entry);
        if (r === 'false') return 'false';
        if (r === 'undefined') result = 'undefined';
      }
      return result;
    }
    case 'or': {
      let result: Tri = 'false';
      for (const f of filter.filters) {
        const r = evaluate(f, entry);
        if (r === 'true') return 'true';
        if (r === 'undefined') result = 'undefined';
      }
      return result;
    }
    case 'not': {
      const r = evaluate(filter.filter, entry);
      return r === 'true' ? 'false' : r === 'false' ? 'true' : 'undefined';
    }
    case 'present': {
      const name = baseName(filter.attribute);
      if (name === 'objectclass') return 'true';
      return (entry.values.get(name)?.length ?? 0) > 0 ? 'true' : 'false';
    }
    case 'equality':
    case 'approx': {
      const name = baseName(filter.attribute);
      const wanted = prepareFor(name, filter.value);
      const values = entry.values.get(name) ?? [];
      return values.includes(wanted) ? 'true' : 'false';
    }
    case 'substrings': {
      const name = baseName(filter.attribute);
      const values = entry.values.get(name) ?? [];
      const initial = filter.initial === null ? null : prepare(filter.initial);
      const final = filter.final === null ? null : prepare(filter.final);
      const any = filter.any.map(prepare);
      const matches = (value: string): boolean => {
        let rest = value;
        if (initial !== null) {
          if (!rest.startsWith(initial)) return false;
          rest = rest.slice(initial.length);
        }
        if (final !== null) {
          if (!rest.endsWith(final)) return false;
          rest = rest.slice(0, rest.length - final.length);
        }
        for (const part of any) {
          const at = rest.indexOf(part);
          if (at < 0) return false;
          rest = rest.slice(at + part.length);
        }
        return true;
      };
      return values.some(matches) ? 'true' : 'false';
    }
    case 'greaterOrEqual':
    case 'lessOrEqual': {
      const name = baseName(filter.attribute);
      if (DN_VALUED.has(name)) return 'undefined';
      const raw = entry.source.attributes;
      const rawValues = [
        ...Object.entries(raw),
        ...Object.entries(entry.source.operational ?? {}),
      ].flatMap(([k, v]) => (k.toLowerCase() === name ? v : []));
      if (rawValues.length === 0) return 'false';
      const ge = filter.type === 'greaterOrEqual';
      if (TIMESTAMPS.has(name)) {
        const wanted = parseGeneralizedTime(filter.value);
        if (wanted === null) return 'undefined';
        let result: Tri = 'false';
        for (const v of rawValues) {
          const t = parseGeneralizedTime(v);
          if (t === null) result = 'undefined';
          else if (ge ? t >= wanted : t <= wanted) return 'true';
        }
        return result;
      }
      const wanted = prepare(filter.value);
      return (entry.values.get(name) ?? []).some((v) => (ge ? v >= wanted : v <= wanted)) ? 'true' : 'false';
    }
    case 'unsupported':
      return 'undefined';
  }
}

export function matchesFilter(filter: Filter, entry: PreparedEntry): boolean {
  return evaluate(filter, entry) === 'true';
}

/**
 * The attributes to return for a requested list (RFC 4511 4.5.1.8): empty or
 * `*` means every user attribute, `+` every operational one, `1.1` none, and
 * any other name that attribute in whichever set holds it.
 */
export function selectAttributes(entry: DirectoryEntry, requested: string[], typesOnly: boolean): EntryOut {
  const wanted = requested.map(baseName);
  const onlyNoAttrs = wanted.length === 1 && wanted[0] === '1.1';
  const allUser = !onlyNoAttrs && (wanted.length === 0 || wanted.includes('*'));
  const allOperational = wanted.includes('+');
  const named = new Set(wanted);

  const out: EntryOut['attributes'] = [];
  const consider = (attrs: Record<string, string[]> | undefined, all: boolean) => {
    for (const [name, values] of Object.entries(attrs ?? {})) {
      if (values.length === 0) continue;
      if (onlyNoAttrs) continue;
      if (!all && !named.has(name.toLowerCase())) continue;
      out.push({ type: name, values: typesOnly ? [] : values });
    }
  };
  consider(entry.attributes, allUser);
  consider(entry.operational, allOperational);
  return { dn: entry.dn, attributes: out };
}

/** Normalised form of an entry's DN, computed once by whoever builds it. */
export function entryKey(entry: DirectoryEntry): string {
  return normalizeDn(entry.dn);
}
