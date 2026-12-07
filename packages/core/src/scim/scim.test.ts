import { describe, expect, it } from 'vitest';
import {
  ScimError,
  SCIM_USER_SCHEMA,
  parseScimUser,
  projectScimResource,
  scimGroupVersion,
  scimUserVersion,
  scimVersionMatches,
  toScimGroup,
  toScimList,
  toScimUser,
} from './resource.js';
import { parsePagination } from './filter.js';
import { interpretPatch } from './patch.js';

const BASE = 'https://acme.test/scim/v2';

describe('parseScimUser', () => {
  it('takes the primary address when several are given', () => {
    // Entra sends several with one flagged.
    expect(
      parseScimUser({
        userName: 'ada',
        emails: [{ value: 'alt@x.test' }, { value: 'main@x.test', primary: true }],
      }).email,
    ).toBe('main@x.test');
  });

  it('falls back to the first when none is flagged primary', () => {
    // Okta sends a single address with no `primary`. Requiring the flag would
    // take no address at all, and an account with no email is one nothing can
    // reach.
    expect(
      parseScimUser({ userName: 'ada', emails: [{ value: 'only@x.test' }] }).email,
    ).toBe('only@x.test');
  });

  it('builds a display name from the name object when none is given', () => {
    expect(
      parseScimUser({
        userName: 'ada',
        name: { givenName: 'Ada', familyName: 'Lovelace' },
      }).displayName,
    ).toBe('Ada Lovelace');
  });

  it('falls back to the userName rather than an empty name', () => {
    // An account with no readable name cannot be picked out of a list.
    expect(parseScimUser({ userName: 'ada' }).displayName).toBe('ada');
  });

  it('defaults active to true', () => {
    // A POST saying nothing about `active` is creating an active user.
    // Defaulting to false would provision accounts nobody can use, and the IdP
    // would report success.
    expect(parseScimUser({ userName: 'ada' }).active).toBe(true);
  });

  it('reads active:false', () => {
    expect(parseScimUser({ userName: 'ada', active: false }).active).toBe(false);
  });

  it('IGNORES a password, completely', () => {
    // Syntra's password rules live in authorize() and the password services. A
    // provisioning protocol is not the place to route around them, and
    // dropping it in the PARSER means no route can forget to.
    const parsed = parseScimUser({ userName: 'ada', password: 'hunter2' });

    expect(JSON.stringify(parsed)).not.toContain('hunter2');
    expect(parsed).not.toHaveProperty('password');
  });

  it('refuses a body with no userName', () => {
    expect(() => parseScimUser({})).toThrow(ScimError);
  });

  it('refuses a body that is not an object', () => {
    expect(() => parseScimUser('nope')).toThrow(ScimError);
  });
});

describe('toScimUser', () => {
  const row = {
    id: 'u-1',
    login: 'ada',
    email: 'ada@acme.test',
    displayName: 'Ada Lovelace',
    status: 'active',
    sourceAnchor: 'e-1',
    createdAt: new Date('2026-08-30T00:00:00Z'),
    updatedAt: new Date('2026-09-02T00:00:00Z'),
  };

  it('carries the schema urn, the id and a location', () => {
    const resource = toScimUser(row, BASE);

    expect(resource.schemas).toEqual([SCIM_USER_SCHEMA]);
    expect(resource.id).toBe('u-1');
    expect((resource.meta as Record<string, unknown>).location).toBe(`${BASE}/Users/u-1`);
  });

  it('reports the anchor as externalId, which is what an IdP correlates on', () => {
    expect(toScimUser(row, BASE).externalId).toBe('e-1');
  });

  it('omits externalId entirely when there is none', () => {
    // Rather than null: a client reading `externalId: null` may store it.
    expect(toScimUser({ ...row, sourceAnchor: null }, BASE)).not.toHaveProperty('externalId');
  });

  it('reports an inactive account as active:false', () => {
    expect(toScimUser({ ...row, status: 'inactive' }, BASE).active).toBe(false);
  });

  it('never carries a password', () => {
    expect(JSON.stringify(toScimUser(row, BASE))).not.toContain('password');
  });

  it('reports the address as the primary work address', () => {
    expect(toScimUser(row, BASE).emails).toEqual([
      { value: 'ada@acme.test', type: 'work', primary: true },
    ]);
  });

  it('carries created, lastModified and a weak version in meta', () => {
    const meta = toScimUser(row, BASE).meta as Record<string, unknown>;

    expect(meta.created).toBe('2026-08-30T00:00:00.000Z');
    expect(meta.lastModified).toBe('2026-09-02T00:00:00.000Z');
    expect(meta.version).toMatch(/^W\/"[0-9a-f]{24}"$/);
    expect(meta.version).toBe(scimUserVersion(row));
  });

  it('changes the version when something a client can see changes, and only then', () => {
    expect(scimUserVersion({ ...row, displayName: 'Ada L' })).not.toBe(scimUserVersion(row));
    expect(scimUserVersion({ ...row, status: 'inactive' })).not.toBe(scimUserVersion(row));
    expect(scimUserVersion({ ...row, updatedAt: new Date() })).toBe(scimUserVersion(row));
  });
});

describe('group versions', () => {
  const group = { id: 'g-1', name: 'Payroll', status: 'active', sourceAnchor: null };
  const ada = { id: 'u-1', displayName: 'Ada' };
  const bob = { id: 'u-2', displayName: 'Bob' };

  it('changes when a member is added, and not with the order members are read in', () => {
    expect(scimGroupVersion(group, [ada])).not.toBe(scimGroupVersion(group, []));
    expect(scimGroupVersion(group, [ada, bob])).toBe(scimGroupVersion(group, [bob, ada]));
  });

  it('is what meta.version carries', () => {
    const meta = toScimGroup(group, [ada], BASE).meta as Record<string, unknown>;

    expect(meta.version).toBe(scimGroupVersion(group, [ada]));
  });
});

describe('scimVersionMatches', () => {
  it('compares weakly, so a tag matches with or without W/', () => {
    expect(scimVersionMatches('W/"abc"', 'W/"abc"')).toBe(true);
    expect(scimVersionMatches('"abc"', 'W/"abc"')).toBe(true);
    expect(scimVersionMatches('W/"abd"', 'W/"abc"')).toBe(false);
  });

  it('reads a list, and * as any version', () => {
    expect(scimVersionMatches('W/"x", W/"abc"', 'W/"abc"')).toBe(true);
    expect(scimVersionMatches('*', 'W/"abc"')).toBe(true);
  });

  it('matches nothing for a malformed tag', () => {
    expect(scimVersionMatches('abc', 'W/"abc"')).toBe(false);
    expect(scimVersionMatches('', 'W/"abc"')).toBe(false);
  });
});

describe('projectScimResource', () => {
  const resource = { schemas: ['s'], id: 'g-1', displayName: 'Payroll', members: [], meta: {} };

  it('drops excludedAttributes, which is how Entra reads a group without its members', () => {
    expect(projectScimResource(resource, undefined, 'members')).toEqual({
      schemas: ['s'],
      id: 'g-1',
      displayName: 'Payroll',
      meta: {},
    });
  });

  it('returns only attributes, and always schemas, id and meta', () => {
    expect(projectScimResource(resource, 'DisplayName', undefined)).toEqual({
      schemas: ['s'],
      id: 'g-1',
      displayName: 'Payroll',
      meta: {},
    });
  });

  it('returns everything when neither is given', () => {
    expect(projectScimResource(resource, undefined, undefined)).toBe(resource);
  });
});

describe('toScimList', () => {
  it('is 1-based, as the RFC says and everybody gets wrong once', () => {
    expect(toScimList([], 0, 1).startIndex).toBe(1);
  });

  it('reports the whole matching set, not the page', () => {
    // How a client knows to ask for another page.
    const list = toScimList([{}, {}], 57, 1);

    expect(list.totalResults).toBe(57);
    expect(list.itemsPerPage).toBe(2);
  });
});

describe('parsePagination', () => {
  it('defaults to the first page and the cap', () => {
    expect(parsePagination(undefined, undefined, 100)).toEqual({ startIndex: 1, count: 100 });
  });

  it('reads a startIndex below 1 as 1, as RFC 7644 3.4.2.4 says', () => {
    expect(parsePagination('0', undefined, 100).startIndex).toBe(1);
    expect(parsePagination('-5', undefined, 100).startIndex).toBe(1);
  });

  it('reads a negative count as 0', () => {
    expect(parsePagination('1', '-1', 100).count).toBe(0);
  });

  it('caps count rather than refusing it', () => {
    // Asking for more than the server will give is not an error, and
    // ServiceProviderConfig publishes the cap so a client can know first.
    expect(parsePagination('1', '5000', 100).count).toBe(100);
  });

  it('refuses a startIndex or count that is not an integer', () => {
    expect(() => parsePagination('1', 'lots', 100)).toThrow(ScimError);
    expect(() => parsePagination('first', undefined, 100)).toThrow(ScimError);
    expect(() => parsePagination('1.5', undefined, 100)).toThrow(ScimError);
  });
});

describe('interpretPatch', () => {
  it('reads the RFC form, which names a path', () => {
    expect(
      interpretPatch({ Operations: [{ op: 'replace', path: 'active', value: false }] }),
    ).toEqual([{ kind: 'setActive', value: false }]);
  });

  it("reads Entra's pathless form, which is what actually arrives", () => {
    // A server implementing only the pathed form finds no path it recognises
    // and, if careless, answers 200 having changed nothing -- the IdP records
    // a successful deprovision and the account stays live.
    expect(
      interpretPatch({ Operations: [{ op: 'replace', value: { active: false } }] }),
    ).toEqual([{ kind: 'setActive', value: false }]);
  });

  it('reads the string "False" some clients send', () => {
    // Treating a non-empty string as truthy would reactivate an account
    // somebody was deprovisioning.
    expect(
      interpretPatch({ Operations: [{ op: 'replace', path: 'active', value: 'False' }] }),
    ).toEqual([{ kind: 'setActive', value: false }]);
  });

  it('refuses a remove of active rather than reading the absent value as true', () => {
    // `remove` carries no value. Read through the same comparison as a
    // replace, `undefined !== false` is true, and a client that meant "take
    // this attribute away" has reactivated the account it was deprovisioning.
    expect(() =>
      interpretPatch({ Operations: [{ op: 'remove', path: 'active' }] }),
    ).toThrow(expect.objectContaining({ status: 400, scimType: 'invalidPath' }));
  });

  it('accepts only a boolean or the strings true and false for active', () => {
    // Anything else is a client bug, and guessing what it meant means either
    // deactivating somebody by accident or leaving somebody live by accident.
    for (const value of [0, null, {}, 'yes', '']) {
      expect(() =>
        interpretPatch({ Operations: [{ op: 'replace', path: 'active', value }] }),
      ).toThrow(expect.objectContaining({ status: 400, scimType: 'invalidValue' }));
    }
    expect(
      interpretPatch({ Operations: [{ op: 'replace', path: 'active', value: 'TRUE' }] }),
    ).toEqual([{ kind: 'setActive', value: true }]);
  });

  it('reads add and remove of members', () => {
    expect(
      interpretPatch({
        Operations: [{ op: 'add', path: 'members', value: [{ value: 'u-1' }] }],
      }),
    ).toEqual([{ kind: 'addMembers', ids: ['u-1'] }]);

    expect(
      interpretPatch({
        Operations: [{ op: 'remove', path: 'members', value: [{ value: 'u-1' }] }],
      }),
    ).toEqual([{ kind: 'removeMembers', ids: ['u-1'] }]);
  });

  it('reads a bare remove of members as clearing them', () => {
    expect(interpretPatch({ Operations: [{ op: 'remove', path: 'members' }] })).toEqual([
      { kind: 'clearMembers' },
    ]);
  });

  it('reads replace of members as the whole set, not as an add', () => {
    // A whole-set assignment treated as an add leaves the members being taken
    // away in place.
    expect(
      interpretPatch({
        Operations: [{ op: 'replace', path: 'members', value: [{ value: 'u-1' }] }],
      }),
    ).toEqual([{ kind: 'replaceMembers', ids: ['u-1'] }]);
    expect(
      interpretPatch({ Operations: [{ op: 'replace', path: 'members', value: [] }] }),
    ).toEqual([{ kind: 'replaceMembers', ids: [] }]);
  });

  it('reads the filtered remove of one member', () => {
    // Entra and Okta remove a member this way, with no value.
    expect(
      interpretPatch({ Operations: [{ op: 'remove', path: 'members[value eq "u-1"]' }] }),
    ).toEqual([{ kind: 'removeMembers', ids: ['u-1'] }]);
    expect(
      interpretPatch({ Operations: [{ op: 'Remove', path: 'Members[ Value EQ "a\\"b" ]' }] }),
    ).toEqual([{ kind: 'removeMembers', ids: ['a"b'] }]);
  });

  it('refuses any other members filter, and a filter on add or replace', () => {
    const refused = (path: string, op = 'remove') => {
      try {
        interpretPatch({ Operations: [{ op, path, value: [{ value: 'u-1' }] }] });
      } catch (error) {
        return error as ScimError;
      }
      throw new Error(`${path} was accepted`);
    };
    expect(refused('members[display eq "Ann"]').scimType).toBe('invalidFilter');
    expect(refused('members[value eq "u-1" and value eq "u-2"]').scimType).toBe('invalidFilter');
    expect(refused('members[not (value eq "u-1")]').scimType).toBe('invalidFilter');
    expect(refused('members[value co "u"]').scimType).toBe('invalidFilter');
    expect(refused('members[value eq "\\q"]').scimType).toBe('invalidPath');
    expect(refused('members[value eq "u-1"].display').scimType).toBe('invalidPath');
    expect(refused('members[value eq ""]').scimType).toBe('invalidValue');
    expect(refused('members[value eq "u-1"]', 'add').scimType).toBe('invalidPath');
    expect(refused('members[value eq "u-1"]', 'replace').scimType).toBe('invalidPath');
  });

  it('reads a members filter that names several members with or', () => {
    expect(
      interpretPatch({
        Operations: [{ op: 'remove', path: 'members[value eq "u-1" or value eq "u-2"]' }],
      }),
    ).toEqual([{ kind: 'removeMembers', ids: ['u-1', 'u-2'] }]);
  });

  it("reads Entra's path-less replace whose keys are whole paths", () => {
    // Verbatim from Entra's provisioning service: one operation, a value
    // object keyed by attribute paths, the op capitalised.
    expect(
      interpretPatch({
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [
          {
            op: 'Replace',
            value: {
              displayName: 'Ada King',
              'name.givenName': 'Ada',
              'name.familyName': 'King',
              'emails[type eq "work"].value': 'ada.king@acme.test',
              externalId: 'e-9',
              active: 'False',
            },
          },
        ],
      }),
    ).toEqual([
      { kind: 'setDisplayName', value: 'Ada King' },
      { kind: 'ignored', attribute: 'name.givenName' },
      { kind: 'ignored', attribute: 'name.familyName' },
      { kind: 'setEmail', value: 'ada.king@acme.test' },
      { kind: 'setExternalId', value: 'e-9' },
      { kind: 'setActive', value: false },
    ]);
  });

  it('reads the email by value path, for add, replace and remove', () => {
    const one = (operation: Record<string, unknown>) =>
      interpretPatch({ Operations: [operation] })[0];

    expect(
      one({ op: 'Add', path: 'emails[type eq "work"].value', value: 'a@acme.test' }),
    ).toEqual({ kind: 'setEmail', value: 'a@acme.test' });
    expect(
      one({ op: 'replace', path: 'emails[primary eq true].value', value: 'b@acme.test' }),
    ).toEqual({ kind: 'setEmail', value: 'b@acme.test' });
    expect(
      one({
        op: 'replace',
        path: 'emails',
        value: [{ value: 'alt@acme.test' }, { value: 'c@acme.test', primary: true }],
      }),
    ).toEqual({ kind: 'setEmail', value: 'c@acme.test' });
    expect(one({ op: 'remove', path: 'emails[type eq "work"].value' })).toEqual({
      kind: 'clearEmail',
    });
  });

  it('refuses an email of a type that is not stored', () => {
    expect(() =>
      interpretPatch({
        Operations: [{ op: 'add', path: 'emails[type eq "home"].value', value: 'h@x.test' }],
      }),
    ).toThrow(expect.objectContaining({ status: 400, scimType: 'invalidPath' }));
  });

  it("ignores the id Okta echoes when it renames a group, and a password", () => {
    // Okta: { op: "replace", value: { id: "<group id>", displayName: "New" } }.
    expect(
      interpretPatch({ Operations: [{ op: 'replace', value: { id: 'g-1', displayName: 'New' } }] }),
    ).toEqual([
      { kind: 'ignored', attribute: 'id' },
      { kind: 'setDisplayName', value: 'New' },
    ]);
    expect(
      interpretPatch({ Operations: [{ op: 'replace', value: { password: 'hunter2' } }] }),
    ).toEqual([{ kind: 'ignored', attribute: 'password' }]);
  });

  it('refuses an operation that targets a read-only attribute by path', () => {
    expect(() =>
      interpretPatch({ Operations: [{ op: 'replace', path: 'id', value: 'x' }] }),
    ).toThrow(expect.objectContaining({ status: 400, scimType: 'mutability' }));
  });

  it('reads a path prefixed with the core schema URN, and refuses an extension', () => {
    expect(
      interpretPatch({
        Operations: [
          {
            op: 'replace',
            path: 'urn:ietf:params:scim:schemas:core:2.0:User:userName',
            value: 'ada2',
          },
        ],
      }),
    ).toEqual([{ kind: 'setUserName', value: 'ada2' }]);
    expect(() =>
      interpretPatch({
        Operations: [
          {
            op: 'add',
            path: 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department',
            value: 'R&D',
          },
        ],
      }),
    ).toThrow(expect.objectContaining({ status: 400, scimType: 'invalidPath' }));
  });

  it('refuses a remove with no path, as noTarget', () => {
    expect(() => interpretPatch({ Operations: [{ op: 'remove' }] })).toThrow(
      expect.objectContaining({ status: 400, scimType: 'noTarget' }),
    );
  });

  it('refuses a path it does not implement rather than reporting success', () => {
    // THE case. A patch answering 200 without changing anything is the failure
    // that takes days to find, because the IdP believes it landed and stops
    // retrying.
    expect(() =>
      interpretPatch({ Operations: [{ op: 'replace', path: 'title', value: 'x' }] }),
    ).toThrow(ScimError);
  });

  it('refuses an op it does not implement', () => {
    expect(() =>
      interpretPatch({ Operations: [{ op: 'move', path: 'active', value: false }] }),
    ).toThrow(ScimError);
  });

  it('refuses an empty or absent Operations array', () => {
    expect(() => interpretPatch({ Operations: [] })).toThrow(ScimError);
    expect(() => interpretPatch({})).toThrow(ScimError);
  });

  it('reads several operations in one request', () => {
    expect(
      interpretPatch({
        Operations: [
          { op: 'replace', path: 'displayName', value: 'Ada L' },
          { op: 'replace', path: 'active', value: true },
        ],
      }),
    ).toEqual([
      { kind: 'setDisplayName', value: 'Ada L' },
      { kind: 'setActive', value: true },
    ]);
  });
});
