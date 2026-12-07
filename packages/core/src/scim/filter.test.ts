import { describe, expect, it } from 'vitest';
import { ScimError } from './resource.js';
import {
  SCIM_FILTER_MAX_DEPTH,
  SCIM_FILTER_MAX_LENGTH,
  SCIM_FILTER_MAX_TERMS,
  parseScimFilter,
  parseScimPath,
} from './filter.js';
import { scimFilterWhere, scimOrderBy } from './filter-query.js';

const path = (attribute: string, sub: string | null = null) => ({
  schema: null,
  attribute,
  filter: null,
  sub,
});

const refusal = (run: () => unknown): ScimError => {
  try {
    run();
  } catch (error) {
    if (error instanceof ScimError) return error;
    throw error;
  }
  throw new Error('was accepted');
};

describe('parseScimFilter', () => {
  it('returns null for no filter, which means everything', () => {
    expect(parseScimFilter(undefined)).toBeNull();
    expect(parseScimFilter('  ')).toBeNull();
  });

  it('parses the correlating filters Entra ID and Okta send', () => {
    expect(parseScimFilter('userName eq "ada@acme.test"')).toEqual({
      kind: 'compare',
      path: path('userName'),
      op: 'eq',
      value: 'ada@acme.test',
    });
    expect(parseScimFilter('externalId eq "abc-123"')).toMatchObject({
      path: path('externalId'),
      value: 'abc-123',
    });
  });

  it('is case-insensitive about operators and keeps the attribute as written', () => {
    expect(parseScimFilter('UserName EQ "ada"')).toMatchObject({
      path: path('UserName'),
      op: 'eq',
    });
    expect(parseScimFilter('a eq 1 AND b PR')).toMatchObject({ kind: 'and' });
  });

  it('parses every comparison operator and pr', () => {
    for (const op of ['eq', 'ne', 'co', 'sw', 'ew', 'gt', 'ge', 'lt', 'le']) {
      expect(parseScimFilter(`userName ${op} "a"`)).toMatchObject({ kind: 'compare', op });
    }
    expect(parseScimFilter('externalId pr')).toEqual({ kind: 'present', path: path('externalId') });
  });

  it('reads strings with JSON escapes, numbers, booleans and null', () => {
    const value = (filter: string) => (parseScimFilter(filter) as { value: unknown }).value;

    expect(value('a eq "x\\"y\\\\z\\u00e9"')).toBe('x"y\\zé');
    expect(value('a eq "and (b eq 1) or"')).toBe('and (b eq 1) or');
    expect(value('a gt 42')).toBe(42);
    expect(value('a eq -1.5e2')).toBe(-150);
    expect(value('a eq true')).toBe(true);
    expect(value('a eq False')).toBe(false);
    expect(value('a eq null')).toBeNull();
  });

  it('binds and tighter than or, and both to the left', () => {
    expect(parseScimFilter('a eq 1 or b eq 2 and c eq 3')).toMatchObject({
      kind: 'or',
      left: { path: path('a') },
      right: { kind: 'and', left: { path: path('b') }, right: { path: path('c') } },
    });
    expect(parseScimFilter('a eq 1 and b eq 2 or c eq 3')).toMatchObject({
      kind: 'or',
      left: { kind: 'and' },
      right: { path: path('c') },
    });
  });

  it('reads grouping and not', () => {
    expect(parseScimFilter('(a eq 1 or b eq 2) and not (c pr)')).toMatchObject({
      kind: 'and',
      left: { kind: 'or' },
      right: { kind: 'not', operand: { kind: 'present', path: path('c') } },
    });
  });

  it('reads an attribute whose name starts with an operator word', () => {
    expect(parseScimFilter('notes eq "x" and orbit pr')).toMatchObject({
      kind: 'and',
      left: { path: path('notes') },
      right: { path: path('orbit') },
    });
  });

  it('reads sub-attributes and schema-qualified names', () => {
    expect(parseScimFilter('name.familyName co "love"')).toMatchObject({
      path: path('name', 'familyName'),
    });
    expect(
      parseScimFilter('urn:ietf:params:scim:schemas:core:2.0:User:userName sw "a"'),
    ).toMatchObject({
      path: {
        schema: 'urn:ietf:params:scim:schemas:core:2.0:User',
        attribute: 'userName',
        sub: null,
      },
    });
  });

  it('reads a value path, alone and with a sub-attribute', () => {
    expect(parseScimFilter('emails[type eq "work" and value co "@acme.test"]')).toMatchObject({
      kind: 'valuePath',
      path: { attribute: 'emails', sub: null, filter: { kind: 'and' } },
    });
    expect(parseScimFilter('emails[type eq "work"].value eq "ada@acme.test"')).toMatchObject({
      kind: 'compare',
      op: 'eq',
      value: 'ada@acme.test',
      path: {
        attribute: 'emails',
        sub: 'value',
        filter: { kind: 'compare', path: path('type'), value: 'work' },
      },
    });
    expect(parseScimFilter('emails[type eq "work"] and active eq true')).toMatchObject({
      kind: 'and',
      left: { kind: 'valuePath' },
    });
  });

  it('refuses what is not a filter, as 400 invalidFilter', () => {
    for (const filter of [
      'userName',
      'userName eq',
      'userName eq ada',
      'userName eq "ada',
      'userName is "ada"',
      'userName eq "a" and',
      'userName eq "a" userName eq "b"',
      '(userName eq "a"',
      'userName eq "a")',
      'not userName eq "a"',
      'emails[type eq "work"',
      'emails[emails[type eq "work"]]',
      'name.given.name eq "a"',
      '"userName" eq "a"',
      'userName eq "a"; DROP TABLE "User"',
      "userName eq 'a'",
      'eq "a"',
    ]) {
      const error = refusal(() => parseScimFilter(filter));
      expect(error.status, filter).toBe(400);
      expect(error.scimType, filter).toBe('invalidFilter');
    }
  });

  it('bounds the length, the nesting and the number of comparisons', () => {
    const long = `userName eq "${'a'.repeat(SCIM_FILTER_MAX_LENGTH)}"`;
    expect(refusal(() => parseScimFilter(long)).detail).toMatch(/longer than/);

    const deep = `${'('.repeat(SCIM_FILTER_MAX_DEPTH + 1)}a pr${')'.repeat(SCIM_FILTER_MAX_DEPTH + 1)}`;
    expect(refusal(() => parseScimFilter(deep)).detail).toMatch(/nests deeper/);
    const allowed = `${'('.repeat(SCIM_FILTER_MAX_DEPTH)}a pr${')'.repeat(SCIM_FILTER_MAX_DEPTH)}`;
    expect(parseScimFilter(allowed)).toMatchObject({ kind: 'present' });

    const many = Array.from({ length: SCIM_FILTER_MAX_TERMS + 1 }, () => 'a pr').join(' or ');
    expect(refusal(() => parseScimFilter(many)).detail).toMatch(/more than/);
  });
});

describe('parseScimPath', () => {
  it('reads a PATCH path', () => {
    expect(parseScimPath('members[value eq "u-1"]')).toMatchObject({
      attribute: 'members',
      sub: null,
      filter: { kind: 'compare', value: 'u-1' },
    });
    expect(parseScimPath('name.givenName')).toEqual(path('name', 'givenName'));
  });

  it('refuses anything after the path, as 400 invalidPath', () => {
    expect(refusal(() => parseScimPath('userName eq "a"')).scimType).toBe('invalidPath');
    expect(refusal(() => parseScimPath('emails[')).scimType).toBe('invalidPath');
  });
});

describe('scimFilterWhere', () => {
  const where = (filter: string, kind: 'User' | 'Group' = 'User') =>
    scimFilterWhere(parseScimFilter(filter), kind);
  // No row, and every row: a condition on `id`, which every model has.
  const nothing = { id: { in: [] } };
  const everything = { NOT: nothing };

  it('matches everything for no filter', () => {
    expect(scimFilterWhere(null, 'User')).toEqual({});
  });

  it('maps attributes to the columns that hold them', () => {
    expect(where('userName eq "Ada"')).toEqual({ login: { equals: 'Ada', mode: 'insensitive' } });
    // caseExact, as the core schema has it.
    expect(where('externalId eq "E-1"')).toEqual({ sourceAnchor: { equals: 'E-1' } });
    expect(where('displayName co "love"')).toEqual({
      displayName: { contains: 'love', mode: 'insensitive' },
    });
    expect(where('displayName eq "Payroll"', 'Group')).toEqual({
      name: { equals: 'Payroll', mode: 'insensitive' },
    });
  });

  it('passes the value through as data, whatever it contains', () => {
    const hostile = `x' OR 1=1; --`;
    expect(where(`userName eq ${JSON.stringify(hostile)}`)).toEqual({
      login: { equals: hostile, mode: 'insensitive' },
    });
  });

  it('reads active as the account status', () => {
    expect(where('active eq true')).toEqual({ status: 'active' });
    expect(where('active eq false')).toEqual({ NOT: { status: 'active' } });
    expect(where('active ne "True"')).toEqual({ NOT: { status: 'active' } });
  });

  it('counts a missing externalId as not equal', () => {
    expect(where('externalId ne "e-1"')).toEqual({
      OR: [{ sourceAnchor: null }, { NOT: { sourceAnchor: { equals: 'e-1' } } }],
    });
    expect(where('externalId pr')).toEqual({ NOT: { sourceAnchor: null } });
  });

  it('compares dates with the ordering operators', () => {
    expect(where('meta.lastModified gt "2026-01-31T09:00:00Z"')).toEqual({
      updatedAt: { gt: new Date('2026-01-31T09:00:00Z') },
    });
    expect(refusal(() => where('meta.created gt "yesterday"')).scimType).toBe('invalidFilter');
  });

  it('answers an id that is not a UUID without asking the database to compare it', () => {
    expect(where('id eq "nope"')).toEqual(nothing);
    expect(where('id ne "nope"')).toEqual(everything);
  });

  it('matches %, _ and backslash in co, sw, ew and case-insensitive eq as themselves', () => {
    expect(where('displayName co "100%"')).toEqual({
      displayName: { contains: '100\\%', mode: 'insensitive' },
    });
    expect(where('userName sw "a_"')).toEqual({ login: { startsWith: 'a\\_', mode: 'insensitive' } });
    expect(where('externalId ew "\\\\"')).toEqual({ sourceAnchor: { endsWith: '\\\\' } });
    // Prisma's case-insensitive equals is ILIKE as well.
    expect(where('userName eq "a_a"')).toEqual({ login: { equals: 'a\\_a', mode: 'insensitive' } });
    // A case-sensitive equals is `=`, and is left alone.
    expect(where('externalId eq "a_a"')).toEqual({ sourceAnchor: { equals: 'a_a' } });
  });

  it('reads the stored address as the work address', () => {
    const hasAddress = { email: { not: '' } };
    expect(where('emails[type eq "work"].value eq "ada@acme.test"')).toEqual({
      AND: [
        hasAddress,
        { AND: [everything, { email: { equals: 'ada@acme.test', mode: 'insensitive' } }] },
      ],
    });
    // No home address is stored, for anybody.
    expect(where('emails[type eq "home"]')).toEqual({
      AND: [hasAddress, { AND: [nothing, everything] }],
    });
  });

  it('filters groups by member', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect(where(`members.value eq "${id}"`, 'Group')).toEqual({
      memberships: { some: { AND: [everything, { userId: id }] } },
    });
    expect(where(`members[value eq "${id}"]`, 'Group')).toEqual({
      memberships: { some: { AND: [{ userId: id }, everything] } },
    });
  });

  it('combines with and, or and not', () => {
    expect(where('userName sw "a" and not (active eq false or externalId pr)')).toEqual({
      AND: [
        { login: { startsWith: 'a', mode: 'insensitive' } },
        { NOT: { OR: [{ NOT: { status: 'active' } }, { NOT: { sourceAnchor: null } }] } },
      ],
    });
  });

  it('refuses an attribute Syntra does not store, naming it and what works', () => {
    for (const filter of [
      'title eq "x"',
      'name.familyName eq "x"',
      'addresses[type eq "work"].locality eq "x"',
      'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department eq "x"',
      'emails.display eq "x"',
      'password eq "x"',
      'members.value eq "x"',
    ]) {
      const error = refusal(() => where(filter));
      expect(error.status, filter).toBe(400);
      expect(error.scimType, filter).toBe('invalidFilter');
    }
    expect(refusal(() => where('title eq "x"')).detail).toContain("'title'");
    expect(refusal(() => where('title eq "x"')).detail).toContain('userName');
    expect(refusal(() => where('userName eq "x"', 'Group')).detail).toContain('members.value');
  });

  it('refuses an operator that has no meaning for the attribute', () => {
    for (const filter of [
      'userName gt "m"',
      'active co "t"',
      'id sw "1"',
      'meta.created co "2026"',
      'userName eq 5',
      'active eq "maybe"',
    ]) {
      expect(refusal(() => where(filter)).scimType, filter).toBe('invalidFilter');
    }
  });
});

describe('scimOrderBy', () => {
  const fallback = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

  it('keeps the default order when no sortBy is given', () => {
    expect(scimOrderBy('User', undefined, 'descending', fallback)).toBe(fallback);
  });

  it('sorts by the column and always ends with the id', () => {
    expect(scimOrderBy('User', 'userName', undefined, fallback)).toEqual([
      { login: 'asc' },
      { id: 'asc' },
    ]);
    expect(scimOrderBy('User', 'meta.lastModified', 'descending', fallback)).toEqual([
      { updatedAt: 'desc' },
      { id: 'asc' },
    ]);
    expect(scimOrderBy('User', 'emails.value', 'ascending', fallback)).toEqual([
      { email: 'asc' },
      { id: 'asc' },
    ]);
    expect(scimOrderBy('Group', 'displayName', 'Descending', fallback)).toEqual([
      { name: 'desc' },
      { id: 'asc' },
    ]);
  });

  it('puts resources with no value last ascending and first descending', () => {
    expect(scimOrderBy('User', 'externalId', 'ascending', fallback)[0]).toEqual({
      sourceAnchor: { sort: 'asc', nulls: 'last' },
    });
    expect(scimOrderBy('User', 'externalId', 'descending', fallback)[0]).toEqual({
      sourceAnchor: { sort: 'desc', nulls: 'first' },
    });
  });

  it('refuses an attribute it cannot sort by, and a sortOrder that is neither', () => {
    expect(refusal(() => scimOrderBy('User', 'title', undefined, fallback)).scimType).toBe(
      'invalidPath',
    );
    expect(refusal(() => scimOrderBy('Group', 'members.value', undefined, fallback)).status).toBe(
      400,
    );
    expect(refusal(() => scimOrderBy('User', 'userName', 'up', fallback)).scimType).toBe(
      'invalidValue',
    );
  });
});
