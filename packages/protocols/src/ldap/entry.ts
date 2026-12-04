/**
 * Directory entries, filter evaluation and attribute selection.
 *
 * Filters evaluate to TRUE, FALSE or UNDEFINED (RFC 4511 section 4.5.1.7):
 * a filter this server does not implement (greaterOrEqual, lessOrEqual,
 * extensibleMatch) is UNDEFINED, and an entry is returned only when the whole
 * filter is TRUE.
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
