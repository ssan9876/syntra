import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  SCIM_BULK_MAX_OPERATIONS,
  SCIM_BULK_MAX_PAYLOAD_SIZE,
  SCIM_BULK_REQUEST_SCHEMA,
  SCIM_BULK_RESPONSE_SCHEMA,
  SCIM_ERROR_SCHEMA,
  SCIM_GROUP_SCHEMA,
  SCIM_PATCH_SCHEMA,
  SCIM_USER_SCHEMA,
  assignRole,
  createPerson as createPersonRecord,
  createRole,
  notificationsSettled,
  createScimSource,
  createUser,
  issueApiToken,
  type Permission,
} from '@syntra/core';
import { buildTestApp, TEST_HOST } from '../../test-support.js';

/**
 * Filters, sorting, ETags, PATCH as Entra ID and Okta send it, and Bulk:
 * the parts of RFC 7643 and 7644 beyond the correlate-create-deactivate loop
 * that `scim.test.ts` covers.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let token: string;
let readOnlyToken: string;

async function tokenFor(permissions: Permission[], label: string) {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, {
      login: `svc-${label}`,
      email: `svc-${label}@machines.test`,
      displayName: `Service ${label}`,
    });
    const role = await createRole(tx, `Role ${label}`, permissions);
    await assignRole(tx, user.id, role.id);
    const issued = await issueApiToken(tx, {
      userId: user.id,
      name: label,
      scopes: [],
      expiresAt: null,
      createdBy: null,
    });
    return issued.token;
  });
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const scim = (
  method: Method,
  path: string,
  payload?: unknown,
  headers: Record<string, string> = {},
  bearer: string = token,
) =>
  ctx.app.inject({
    method,
    url: `/scim/v2${path}`,
    headers: { host: TEST_HOST, authorization: `Bearer ${bearer}`, ...headers },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const patch = (...Operations: unknown[]) => ({ schemas: [SCIM_PATCH_SCHEMA], Operations });

async function createPerson(userName: string, over: Record<string, unknown> = {}) {
  const res = await scim('POST', '/Users', {
    schemas: [SCIM_USER_SCHEMA],
    userName,
    emails: [{ value: `${userName}@acme.test`, primary: true }],
    ...over,
  });
  expect(res.statusCode, res.payload).toBe(201);
  return res;
}

async function createGroup(displayName: string, members: string[] = []) {
  const res = await scim('POST', '/Groups', {
    schemas: [SCIM_GROUP_SCHEMA],
    displayName,
    members: members.map((value) => ({ value })),
  });
  expect(res.statusCode, res.payload).toBe(201);
  return res;
}

/** The userNames a filter matches, service accounts left out, in list order. */
async function matching(filter: string, extra = ''): Promise<string[]> {
  const res = await scim('GET', `/Users?filter=${encodeURIComponent(filter)}${extra}`);
  expect(res.statusCode, `${filter}: ${res.payload}`).toBe(200);
  return (res.json().Resources as { userName: string }[])
    .map((user) => user.userName)
    .filter((name) => !name.startsWith('svc-'));
}

async function groupsMatching(filter: string): Promise<string[]> {
  const res = await scim('GET', `/Groups?filter=${encodeURIComponent(filter)}`);
  expect(res.statusCode, `${filter}: ${res.payload}`).toBe(200);
  return (res.json().Resources as { displayName: string }[]).map((group) => group.displayName);
}

const membersOf = async (groupId: string): Promise<string[]> =>
  ((await scim('GET', `/Groups/${groupId}`)).json().members as { value: string }[])
    .map((member) => member.value)
    .sort();

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await withTenant(ctx.tenantId, (tx) => createScimSource(tx, { name: 'Entra' }));
  token = await tokenFor(
    [PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.IDENTITY_WRITE],
    'rw',
  );
  readOnlyToken = await tokenFor([PERMISSIONS.DIRECTORY_READ], 'ro');
});

describe('filtering users', () => {
  let ada: string;

  beforeEach(async () => {
    ada = (
      await createPerson('ada', { externalId: 'e-1', displayName: 'Ada Lovelace' })
    ).json().id;
    await createPerson('bob', { displayName: 'Bob_Smith' });
    await createPerson('carol', {
      externalId: 'e-3',
      displayName: 'Carol 100%',
      active: false,
      emails: [],
    });
  });

  it('compares text without regard to case, with eq ne co sw ew', async () => {
    expect(await matching('userName eq "ADA"')).toEqual(['ada']);
    expect(await matching('userName sw "A"')).toEqual(['ada']);
    expect(await matching('userName ew "OB"')).toEqual(['bob']);
    expect(await matching('displayName co "lovel"')).toEqual(['ada']);
    expect(await matching('userName ne "ada"')).toEqual(['bob', 'carol']);
  });

  it('compares externalId exactly, and counts a missing one as not equal', async () => {
    expect(await matching('externalId eq "e-1"')).toEqual(['ada']);
    expect(await matching('externalId eq "E-1"')).toEqual([]);
    expect(await matching('externalId ne "e-1"')).toEqual(['bob', 'carol']);
    expect(await matching('externalId pr')).toEqual(['ada', 'carol']);
    expect(await matching('not (externalId pr)')).toEqual(['bob']);
  });

  it('filters on active', async () => {
    expect(await matching('active eq false')).toEqual(['carol']);
    expect(await matching('active eq true and userName sw "b"')).toEqual(['bob']);
  });

  it('filters on the address, by value path as Entra writes it', async () => {
    expect(await matching('emails[type eq "work"].value eq "ADA@acme.test"')).toEqual(['ada']);
    expect(await matching('emails.value ew "@acme.test"')).toEqual(['ada', 'bob']);
    expect(await matching('emails[type eq "work" and value co "bob"]')).toEqual(['bob']);
    expect(await matching('emails[type eq "home"]')).toEqual([]);
    expect(await matching('not (emails pr)')).toEqual(['carol']);
  });

  it('filters on id and on meta dates', async () => {
    expect(await matching(`id eq "${ada}"`)).toEqual(['ada']);
    expect(await matching('id eq "not-a-uuid"')).toEqual([]);
    expect(await matching('meta.created gt "2001-01-01T00:00:00Z" and userName eq "ada"')).toEqual([
      'ada',
    ]);
    expect(await matching('meta.lastModified lt "2001-01-01T00:00:00Z"')).toEqual([]);
  });

  it('combines and, or, not and grouping with the right precedence', async () => {
    expect(await matching('userName eq "ada" or userName eq "bob" and active eq false')).toEqual([
      'ada',
    ]);
    expect(
      await matching('(userName eq "ada" or userName eq "carol") and active eq false'),
    ).toEqual(['carol']);
    expect(
      await matching('not (userName eq "ada" or userName sw "svc-") and externalId pr'),
    ).toEqual(['carol']);
  });

  it('reports the size of the filtered set, and pages within it', async () => {
    const res = await scim(
      'GET',
      `/Users?filter=${encodeURIComponent('userName eq "ada" or userName eq "bob"')}&count=1&startIndex=2`,
    );

    expect(res.json().totalResults).toBe(2);
    expect(res.json().itemsPerPage).toBe(1);
    expect(res.json().startIndex).toBe(2);
  });

  it('treats % and _ in a value as the characters they are', async () => {
    expect(await matching('displayName co "%"')).toEqual(['carol']);
    expect(await matching('displayName co "_"')).toEqual(['bob']);
    expect(await matching('displayName ew "0%"')).toEqual(['carol']);
    expect(await matching('displayName sw "Bob_"')).toEqual(['bob']);
    expect(await matching('displayName sw "Bob%"')).toEqual([]);
    expect(await matching('userName sw "%"')).toEqual([]);
    expect(await matching('userName co "\\\\"')).toEqual([]);
    expect(await matching('userName eq "a_a"')).toEqual([]);
    expect(await matching('userName eq "%"')).toEqual([]);
    expect(await matching('externalId co "_"')).toEqual([]);

    // And a value that holds them still finds itself, in any case.
    await createPerson('d_n%', { emails: [] });
    expect(await matching('userName eq "D_N%"')).toEqual(['d_n%']);
    expect(await matching('userName ne "d_n%" and userName sw "d"')).toEqual([]);
  });

  it('answers a startIndex past every resource with an empty page', async () => {
    const res = await scim('GET', '/Users?startIndex=1e300');
    expect(res.statusCode, res.payload).toBe(200);
    expect(res.json().Resources).toEqual([]);
  });

  it('treats a value as data, whatever it contains', async () => {
    for (const hostile of [
      `ada' OR '1'='1`,
      `ada" or "1"="1`,
      `'; DROP TABLE "User"; --`,
      `ada\\`,
      `$1`,
    ]) {
      expect(await matching(`userName eq ${JSON.stringify(hostile)}`), hostile).toEqual([]);
    }
    // And everybody is still there.
    expect(await matching('userName pr')).toEqual(['ada', 'bob', 'carol']);
  });

  it('answers 400 invalidFilter for an attribute Syntra does not store', async () => {
    for (const filter of [
      'title eq "Engineer"',
      'name.familyName eq "Lovelace"',
      'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department eq "R&D"',
      'addresses[type eq "work"].locality eq "London"',
      'userName gt "m"',
      'userName eq "ada" and',
    ]) {
      const res = await scim('GET', `/Users?filter=${encodeURIComponent(filter)}`);
      expect(res.statusCode, filter).toBe(400);
      expect(res.json().scimType, filter).toBe('invalidFilter');
      expect(res.json().schemas).toEqual([SCIM_ERROR_SCHEMA]);
    }
  });

  it('refuses a filter that is too long or too deep', async () => {
    const long = `userName eq "${'a'.repeat(1100)}"`;
    expect((await scim('GET', `/Users?filter=${encodeURIComponent(long)}`)).statusCode).toBe(400);
    const deep = `${'('.repeat(20)}userName pr${')'.repeat(20)}`;
    expect((await scim('GET', `/Users?filter=${encodeURIComponent(deep)}`)).statusCode).toBe(400);
  });

  it("finds nothing of another tenant's, whatever the filter", async () => {
    const other = await prisma.tenant.create({ data: { name: 'Other', slug: 'other' } });
    const zed = await withTenant(other.id, async (tx) => {
      const user = await createUser(tx, { login: 'zed', email: 'zed@other.test', displayName: 'Zed' });
      const group = await tx.group.create({ data: { tenantId: other.id, name: 'Zed group' } });
      await tx.groupMembership.create({ data: { tenantId: other.id, groupId: group.id, userId: user.id } });
      return user;
    });

    expect(await matching('userName eq "zed"')).toEqual([]);
    expect(await matching(`id eq "${zed.id}"`)).toEqual([]);
    expect(await matching('userName pr or emails.value co "other.test"')).toEqual([
      'ada',
      'bob',
      'carol',
    ]);
    expect(await groupsMatching('displayName pr')).toEqual([]);
    expect(await groupsMatching(`members.value eq "${zed.id}"`)).toEqual([]);
    expect(await groupsMatching('members[display co "zed"]')).toEqual([]);
    expect((await scim('GET', `/Users/${zed.id}`)).statusCode).toBe(404);
  });
});

describe('filtering groups', () => {
  it('filters by name, by member and by having members', async () => {
    const ada = (await createPerson('ada', { displayName: 'Ada Lovelace' })).json().id;
    const bob = (await createPerson('bob')).json().id;
    await createGroup('Payroll', [ada]);
    await createGroup('Engineering', [ada, bob]);
    await createGroup('Empty');

    expect(await groupsMatching('displayName sw "pay"')).toEqual(['Payroll']);
    expect(await groupsMatching(`members.value eq "${bob}"`)).toEqual(['Engineering']);
    expect(await groupsMatching(`members[value eq "${ada}"]`)).toEqual(['Engineering', 'Payroll']);
    expect(await groupsMatching('members[display co "lovelace"] and displayName co "roll"')).toEqual(
      ['Payroll'],
    );
    expect(await groupsMatching('not (members pr)')).toEqual(['Empty']);
    expect(await groupsMatching('members.value eq "not-a-uuid"')).toEqual([]);

    const refused = await scim('GET', `/Groups?filter=${encodeURIComponent('userName eq "x"')}`);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().scimType).toBe('invalidFilter');
  });
});

describe('sorting and projection', () => {
  beforeEach(async () => {
    await createPerson('bob', { externalId: 'x-2' });
    await createPerson('ada');
    await createPerson('carol', { externalId: 'x-1' });
  });

  it('sorts by an attribute, in either order', async () => {
    expect(await matching('userName pr', '&sortBy=userName')).toEqual(['ada', 'bob', 'carol']);
    expect(await matching('userName pr', '&sortBy=userName&sortOrder=descending')).toEqual([
      'carol',
      'bob',
      'ada',
    ]);
    // No value sorts last ascending.
    expect(await matching('not (userName sw "svc-")', '&sortBy=externalId')).toEqual([
      'carol',
      'bob',
      'ada',
    ]);
  });

  it('keeps creation order when no sortBy is given', async () => {
    expect(await matching('userName pr')).toEqual(['bob', 'ada', 'carol']);
  });

  it('refuses a sortBy it cannot sort by, and a sortOrder that is neither', async () => {
    const attribute = await scim('GET', '/Users?sortBy=title');
    expect(attribute.statusCode).toBe(400);
    expect(attribute.json().scimType).toBe('invalidPath');
    expect((await scim('GET', '/Users?sortBy=userName&sortOrder=sideways')).statusCode).toBe(400);
  });

  it('sorts groups by displayName descending', async () => {
    await createGroup('Alpha');
    await createGroup('Beta');

    const res = await scim('GET', '/Groups?sortBy=displayName&sortOrder=descending');
    expect(res.json().Resources.map((group: { displayName: string }) => group.displayName)).toEqual(
      ['Beta', 'Alpha'],
    );
  });

  it('leaves out excludedAttributes, which is how Entra reads a group without its members', async () => {
    const ada = (await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "ada"')}`))
      .json().Resources[0].id;
    const group = (await createGroup('Payroll', [ada])).json();

    const one = (await scim('GET', `/Groups/${group.id}?excludedAttributes=members`)).json();
    expect(one).not.toHaveProperty('members');
    expect(one.displayName).toBe('Payroll');

    const listed = (await scim('GET', '/Groups?attributes=displayName')).json().Resources[0];
    expect(Object.keys(listed).sort()).toEqual(['displayName', 'id', 'meta', 'schemas']);
  });
});

describe('ETags', () => {
  it('sends the version as a weak ETag on create, read, replace and patch', async () => {
    const created = await createPerson('ada');
    const version = created.json().meta.version;

    expect(version).toMatch(/^W\/"[0-9a-f]+"$/);
    expect(created.headers.etag).toBe(version);

    const read = await scim('GET', `/Users/${created.json().id}`);
    expect(read.headers.etag).toBe(version);
    expect(read.json().meta.version).toBe(version);

    const patched = await scim(
      'PATCH',
      `/Users/${created.json().id}`,
      patch({ op: 'replace', path: 'displayName', value: 'Ada L' }),
    );
    expect(patched.headers.etag).toBe(patched.json().meta.version);
    expect(patched.headers.etag).not.toBe(version);

    const listed = await scim('GET', `/Users?filter=${encodeURIComponent('userName eq "ada"')}`);
    expect(listed.json().Resources[0].meta.version).toBe(patched.headers.etag);
  });

  it('answers 304 to If-None-Match while the resource is unchanged', async () => {
    const created = await createPerson('ada');
    const { id } = created.json();
    const version = created.headers.etag as string;

    const unchanged = await scim('GET', `/Users/${id}`, undefined, { 'if-none-match': version });
    expect(unchanged.statusCode).toBe(304);
    expect(unchanged.payload).toBe('');
    expect(unchanged.headers.etag).toBe(version);

    await scim('PATCH', `/Users/${id}`, patch({ op: 'replace', path: 'active', value: false }));

    const changed = await scim('GET', `/Users/${id}`, undefined, { 'if-none-match': version });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().active).toBe(false);
  });

  it('answers 412 to PUT, PATCH and DELETE whose If-Match is stale, and changes nothing', async () => {
    const created = await createPerson('ada');
    const { id } = created.json();
    const stale = created.headers.etag as string;
    await scim('PATCH', `/Users/${id}`, patch({ op: 'replace', path: 'displayName', value: 'Now' }));

    const conditional = { 'if-match': stale };
    const put = await scim('PUT', `/Users/${id}`, { userName: 'renamed' }, conditional);
    const patched = await scim(
      'PATCH',
      `/Users/${id}`,
      patch({ op: 'replace', path: 'active', value: false }),
      conditional,
    );
    const deleted = await scim('DELETE', `/Users/${id}`, undefined, conditional);

    for (const res of [put, patched, deleted]) {
      expect(res.statusCode).toBe(412);
      expect(res.json().schemas).toEqual([SCIM_ERROR_SCHEMA]);
      expect(res.json().status).toBe('412');
    }
    const now = (await scim('GET', `/Users/${id}`)).json();
    expect(now.userName).toBe('ada');
    expect(now.displayName).toBe('Now');
    expect(now.active).toBe(true);
  });

  it('carries out a write whose If-Match is current, or *', async () => {
    const created = await createPerson('ada');
    const { id } = created.json();

    const patched = await scim(
      'PATCH',
      `/Users/${id}`,
      patch({ op: 'replace', path: 'displayName', value: 'Ada L' }),
      { 'if-match': created.headers.etag as string },
    );
    expect(patched.statusCode).toBe(200);

    const put = await scim('PUT', `/Users/${id}`, { userName: 'ada', displayName: 'Ada' }, {
      'if-match': '*',
    });
    expect(put.statusCode).toBe(200);

    const deleted = await scim('DELETE', `/Users/${id}`, undefined, {
      'if-match': `W/"nope", ${put.headers.etag as string}`,
    });
    expect(deleted.statusCode).toBe(204);
  });

  it('lets only one of two writers holding the same version through', async () => {
    const created = await createPerson('ada');
    const { id } = created.json();
    const conditional = { 'if-match': created.headers.etag as string };

    const results = await Promise.all(
      ['First', 'Second'].map((value) =>
        scim('PATCH', `/Users/${id}`, patch({ op: 'replace', path: 'displayName', value }), conditional),
      ),
    );

    expect(results.map((res) => res.statusCode).sort()).toEqual([200, 412]);
  });

  it('versions a group by its members too', async () => {
    const ada = (await createPerson('ada')).json().id;
    const bob = (await createPerson('bob')).json().id;
    const group = await createGroup('Payroll', [ada]);
    const { id } = group.json();
    const before = group.headers.etag as string;

    const added = await scim(
      'PATCH',
      `/Groups/${id}`,
      patch({ op: 'add', path: 'members', value: [{ value: bob }] }),
      { 'if-match': before },
    );
    expect(added.statusCode).toBe(200);
    expect(added.headers.etag).not.toBe(before);

    const stale = await scim(
      'PATCH',
      `/Groups/${id}`,
      patch({ op: 'remove', path: `members[value eq "${ada}"]` }),
      { 'if-match': before },
    );
    expect(stale.statusCode).toBe(412);
    expect(await membersOf(id)).toEqual([ada, bob].sort());

    const read = await scim('GET', `/Groups/${id}`, undefined, {
      'if-none-match': added.headers.etag as string,
    });
    expect(read.statusCode).toBe(304);
  });
});

describe('PATCH as Entra ID sends it', () => {
  it('reads a path-less Replace whose value is keyed by attribute paths', async () => {
    const { id } = (
      await createPerson('ada', { name: { givenName: 'Ada', familyName: 'Lovelace' } })
    ).json();

    const res = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [
        {
          op: 'Replace',
          value: {
            displayName: 'Ada King',
            'name.givenName': 'Ada',
            'name.familyName': 'King',
            externalId: 'entra-object-id',
            userName: 'ada.king',
          },
        },
      ],
    });

    expect(res.statusCode, res.payload).toBe(200);
    expect(res.json()).toMatchObject({
      userName: 'ada.king',
      displayName: 'Ada King',
      externalId: 'entra-object-id',
    });
  });

  it('deactivates on the string "False", and reactivates on "True"', async () => {
    const { id } = (await createPerson('ada')).json();

    const off = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'Replace', path: 'active', value: 'False' }],
    });
    expect(off.statusCode).toBe(200);
    expect(off.json().active).toBe(false);

    const on = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'Replace', value: { active: 'True' } }],
    });
    expect(on.json().active).toBe(true);
  });

  it('sets the address by Add on a value path, and takes it away by Remove', async () => {
    const { id } = (await createPerson('ada', { emails: [] })).json();

    const added = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'Add', path: 'emails[type eq "work"].value', value: 'ada@acme.test' }],
    });
    expect(added.statusCode, added.payload).toBe(200);
    expect(added.json().emails).toEqual([{ value: 'ada@acme.test', type: 'work', primary: true }]);

    const removed = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'Remove', path: 'emails[type eq "work"].value' }],
    });
    expect(removed.json().emails).toEqual([]);
  });

  it('adds members, and removes them in both forms Entra uses', async () => {
    const ada = (await createPerson('ada')).json().id;
    const bob = (await createPerson('bob')).json().id;
    const { id } = (await createGroup('Payroll')).json();

    const added = await scim('PATCH', `/Groups/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [
        { op: 'Add', path: 'members', value: [{ $ref: null, value: ada }, { $ref: null, value: bob }] },
      ],
    });
    expect(added.statusCode, added.payload).toBe(200);
    expect(await membersOf(id)).toEqual([ada, bob].sort());

    // The form Entra sends by default: Remove with the member as a value.
    await scim('PATCH', `/Groups/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'Remove', path: 'members', value: [{ $ref: null, value: ada }] }],
    });
    expect(await membersOf(id)).toEqual([bob]);

    // The RFC form, which Entra sends with its compliance flag set.
    const filtered = await scim('PATCH', `/Groups/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'Remove', path: `members[value eq "${bob}"]` }],
    });
    expect(filtered.statusCode, filtered.payload).toBe(200);
    expect(await membersOf(id)).toEqual([]);
  });

  it('reads member ids as ids: once each, in any case, and refuses one that is not a UUID', async () => {
    const ada = (await createPerson('ada')).json().id as string;
    const { id } = (await createGroup('Payroll')).json();

    const twice = await scim(
      'PATCH',
      `/Groups/${id}`,
      patch({ op: 'Add', path: 'members', value: [{ value: ada }, { value: ada.toUpperCase() }] }),
    );
    expect(twice.statusCode, twice.payload).toBe(200);
    expect(await membersOf(id)).toEqual([ada]);

    const malformed = await scim(
      'PATCH',
      `/Groups/${id}`,
      patch({ op: 'Add', path: 'members', value: [{ value: 'not-a-uuid' }] }),
    );
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().scimType).toBe('invalidValue');
    expect(malformed.json().detail).toContain('not-a-uuid');

    const removeNobody = await scim(
      'PATCH',
      `/Groups/${id}`,
      patch({ op: 'Remove', path: 'members', value: [{ value: 'not-a-uuid' }] }),
    );
    expect(removeNobody.statusCode).toBe(200);
    expect(await membersOf(id)).toEqual([ada]);
  });

  it('answers 409 uniqueness when a PATCH moves externalId onto another account', async () => {
    await createPerson('ada', { externalId: 'e-1' });
    const { id } = (await createPerson('bob', { externalId: 'e-2' })).json();

    const res = await scim('PATCH', `/Users/${id}`, patch({ op: 'Replace', path: 'externalId', value: 'e-1' }));

    expect(res.statusCode).toBe(409);
    expect(res.json().scimType).toBe('uniqueness');
  });

  it('still refuses an attribute it does not store, changing nothing', async () => {
    const { id } = (await createPerson('ada')).json();

    const res = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [
        {
          op: 'Replace',
          value: {
            displayName: 'Changed',
            'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department': 'R&D',
          },
        },
      ],
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().scimType).toBe('invalidPath');
    expect((await scim('GET', `/Users/${id}`)).json().displayName).toBe('ada');
  });
});

describe('PATCH and PUT as Okta sends them', () => {
  it('deactivates on a path-less replace of active', async () => {
    const { id } = (await createPerson('ada')).json();

    const res = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'replace', value: { active: false } }],
    });

    expect(res.json().active).toBe(false);
  });

  it('accepts a password in a PATCH and stores nothing of it', async () => {
    const { id } = (await createPerson('ada')).json();

    const res = await scim('PATCH', `/Users/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'replace', value: { password: 'hunter2-hunter2' } }],
    });

    expect(res.statusCode).toBe(200);
    const events = await withTenant(ctx.tenantId, (tx) => tx.auditEvent.findMany());
    expect(JSON.stringify(events)).not.toContain('hunter2');
  });

  it('renames a group when the value echoes its id', async () => {
    const { id } = (await createGroup('Payroll')).json();

    const res = await scim('PATCH', `/Groups/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [{ op: 'replace', value: { id, displayName: 'Payroll EU' } }],
    });

    expect(res.statusCode, res.payload).toBe(200);
    expect(res.json().displayName).toBe('Payroll EU');
  });

  it('replaces the membership with exactly the members named', async () => {
    const ada = (await createPerson('ada')).json().id;
    const bob = (await createPerson('bob')).json().id;
    const carol = (await createPerson('carol')).json().id;
    const { id } = (await createGroup('Payroll', [ada, bob])).json();

    const res = await scim('PATCH', `/Groups/${id}`, {
      schemas: [SCIM_PATCH_SCHEMA],
      Operations: [
        {
          op: 'replace',
          path: 'members',
          value: [
            { value: bob, display: 'bob' },
            { value: carol, display: 'carol' },
          ],
        },
      ],
    });

    expect(res.statusCode, res.payload).toBe(200);
    expect(await membersOf(id)).toEqual([bob, carol].sort());
  });

  it('replaces a whole group by PUT, and refuses a member from nowhere', async () => {
    const ada = (await createPerson('ada')).json().id;
    const bob = (await createPerson('bob')).json().id;
    const { id } = (await createGroup('Payroll', [ada])).json();

    const res = await scim('PUT', `/Groups/${id}`, {
      schemas: [SCIM_GROUP_SCHEMA],
      displayName: 'Payroll EU',
      externalId: 'okta-g-1',
      members: [{ value: bob }],
    });
    expect(res.statusCode, res.payload).toBe(200);
    expect(res.json()).toMatchObject({ displayName: 'Payroll EU', externalId: 'okta-g-1' });
    expect(await membersOf(id)).toEqual([bob]);

    const ghost = await scim('PUT', `/Groups/${id}`, {
      displayName: 'Payroll EU',
      members: [{ value: '11111111-2222-4333-8444-555555555555' }],
    });
    expect(ghost.statusCode).toBe(400);
    expect(await membersOf(id)).toEqual([bob]);
  });

  it('refuses a PUT on a group another source owns', async () => {
    const group = await withTenant(ctx.tenantId, (tx) =>
      tx.group.create({ data: { tenantId: ctx.tenantId, name: 'Hand made' } }),
    );

    const res = await scim('PUT', `/Groups/${group.id}`, { displayName: 'Taken over' });

    expect(res.statusCode).toBe(409);
    expect(res.json().scimType).toBe('mutability');
  });
});

describe('bulk', () => {
  const bulk = (Operations: unknown[], extra: Record<string, unknown> = {}) => ({
    schemas: [SCIM_BULK_REQUEST_SCHEMA],
    Operations,
    ...extra,
  });

  it('creates a group and the user it names by bulkId, whichever comes first', async () => {
    const res = await scim(
      'POST',
      '/Bulk',
      bulk([
        {
          method: 'POST',
          path: '/Groups',
          bulkId: 'payroll',
          data: {
            schemas: [SCIM_GROUP_SCHEMA],
            displayName: 'Payroll',
            members: [{ type: 'User', value: 'bulkId:ada' }],
          },
        },
        {
          method: 'POST',
          path: '/Users',
          bulkId: 'ada',
          data: { schemas: [SCIM_USER_SCHEMA], userName: 'ada' },
        },
        {
          method: 'PATCH',
          path: '/Users/bulkId:ada',
          data: patch({ op: 'replace', path: 'displayName', value: 'Ada Lovelace' }),
        },
      ]),
    );

    expect(res.statusCode, res.payload).toBe(200);
    expect(res.headers['content-type']).toContain('application/scim+json');
    const body = res.json();
    expect(body.schemas).toEqual([SCIM_BULK_RESPONSE_SCHEMA]);
    expect(body.Operations.map((op: { status: string }) => op.status)).toEqual(['201', '201', '200']);
    expect(body.Operations[0]).toMatchObject({ method: 'POST', bulkId: 'payroll' });
    expect(body.Operations[0].location).toMatch(/\/scim\/v2\/Groups\/[0-9a-f-]{36}$/);
    expect(body.Operations[1].version).toMatch(/^W\//);
    expect(body.Operations[0]).not.toHaveProperty('response');

    const adaId = body.Operations[1].location.split('/').pop();
    expect(body.Operations[2].location).toBe(body.Operations[1].location);
    expect(await membersOf(body.Operations[0].location.split('/').pop())).toEqual([adaId]);
    expect((await scim('GET', `/Users/${adaId}`)).json().displayName).toBe('Ada Lovelace');
  });

  it('audits each operation as the request it is, by the service account', async () => {
    await scim(
      'POST',
      '/Bulk',
      bulk([
        { method: 'POST', path: '/Users', bulkId: 'a', data: { userName: 'ada' } },
        { method: 'DELETE', path: '/Users/bulkId:a' },
      ]),
      { 'x-forwarded-for': '203.0.113.9' },
    );

    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({
        where: { action: { startsWith: 'scim.' } },
        orderBy: { sequence: 'asc' },
      }),
    );
    expect(events.map((event) => event.action)).toEqual([
      'scim.user_created',
      'scim.user_deactivated',
    ]);
    const single = await createPerson('bob');
    const reference = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findFirstOrThrow({ where: { targetId: single.json().id } }),
    );
    for (const event of events) {
      expect(event.actorUserId).toBe(reference.actorUserId);
      expect(event.sourceIp).toBe(reference.sourceIp);
    }
  });

  it('reports each failure in SCIM\'s error shape and carries on', async () => {
    const taken = (await createPerson('ada')).json().id;
    const foreign = await withTenant(ctx.tenantId, (tx) =>
      createUser(tx, { login: 'manual', email: 'manual@acme.test', displayName: 'By hand' }),
    );

    const res = await scim(
      'POST',
      '/Bulk',
      bulk([
        { method: 'POST', path: '/Users', bulkId: 'dup', data: { userName: 'ada' } },
        // An account this source does not own: refused exactly as PATCH is.
        {
          method: 'PATCH',
          path: `/Users/${foreign.id}`,
          data: patch({ op: 'replace', path: 'active', value: false }),
        },
        { method: 'DELETE', path: '/Users/11111111-2222-4333-8444-555555555555' },
        { method: 'PUT', path: `/Users/${taken}`, version: 'W/"stale"', data: { userName: 'ada2' } },
        { method: 'POST', path: '/Users', bulkId: 'bob', data: { userName: 'bob' } },
      ]),
    );

    const operations = res.json().Operations;
    expect(operations.map((op: { status: string }) => op.status)).toEqual([
      '409',
      '409',
      '404',
      '412',
      '201',
    ]);
    expect(operations[0].response).toMatchObject({
      schemas: [SCIM_ERROR_SCHEMA],
      status: '409',
      scimType: 'uniqueness',
    });
    expect(operations[1].response.scimType).toBe('mutability');
    const manual = await withTenant(ctx.tenantId, (tx) =>
      tx.user.findUniqueOrThrow({ where: { id: foreign.id } }),
    );
    expect(manual.status).toBe('active');
    expect((await scim('GET', `/Users/${taken}`)).json().userName).toBe('ada');
  });

  it('stops at failOnErrors and leaves the rest unattempted', async () => {
    await createPerson('ada');

    const res = await scim(
      'POST',
      '/Bulk',
      bulk(
        [
          { method: 'POST', path: '/Users', bulkId: 'a', data: { userName: 'ada' } },
          { method: 'POST', path: '/Users', bulkId: 'b', data: { userName: 'bob' } },
          { method: 'POST', path: '/Users', bulkId: 'c', data: { userName: 'carol' } },
        ],
        { failOnErrors: 1 },
      ),
    );

    expect(res.statusCode).toBe(200);
    expect(res.json().Operations).toHaveLength(1);
    expect(res.json().Operations[0].status).toBe('409');
    expect(await matching('userName eq "bob" or userName eq "carol"')).toEqual([]);
  });

  it('fails an operation whose bulkId was never created, or was not created after all', async () => {
    await createPerson('ada');

    const res = await scim(
      'POST',
      '/Bulk',
      bulk([
        { method: 'POST', path: '/Users', bulkId: 'dup', data: { userName: 'ada' } },
        {
          method: 'POST',
          path: '/Groups',
          bulkId: 'g1',
          data: { displayName: 'One', members: [{ value: 'bulkId:dup' }] },
        },
        {
          method: 'POST',
          path: '/Groups',
          bulkId: 'g2',
          data: { displayName: 'Two', members: [{ value: 'bulkId:nobody' }] },
        },
      ]),
    );

    const operations = res.json().Operations;
    expect(operations.map((op: { status: string }) => op.status)).toEqual(['409', '409', '400']);
    expect(operations[1].response.detail).toContain("'dup'");
    expect(operations[2].response.detail).toContain("'nobody'");
    expect(await groupsMatching('displayName pr')).toEqual([]);
  });

  it('fails operations that refer to each other in a circle, and runs neither', async () => {
    const res = await scim(
      'POST',
      '/Bulk',
      bulk([
        { method: 'POST', path: '/Users', bulkId: 'a', data: { userName: 'ada', externalId: 'bulkId:b' } },
        { method: 'POST', path: '/Users', bulkId: 'b', data: { userName: 'bob', externalId: 'bulkId:a' } },
      ]),
    );

    const operations = res.json().Operations;
    expect(operations.map((op: { status: string }) => op.status)).toEqual(['409', '409']);
    expect(operations[0].response.detail).toBe("Circular bulkId reference: 'b'.");
    expect(await matching('userName eq "ada" or userName eq "bob"')).toEqual([]);
  });

  it('refuses the whole request when an operation is malformed, before running any', async () => {
    for (const operation of [
      { method: 'POST', path: '/Bulk', bulkId: 'x', data: {} },
      { method: 'DELETE', path: '/ServiceProviderConfig' },
      { method: 'GET', path: '/Users/11111111-2222-4333-8444-555555555555' },
      { method: 'DELETE', path: '/Users/11111111-2222-4333-8444-555555555555/../../Bulk' },
      { method: 'POST', path: '/Users', data: { userName: 'no-bulk-id' } },
    ]) {
      const res = await scim(
        'POST',
        '/Bulk',
        bulk([{ method: 'POST', path: '/Users', bulkId: 'ok', data: { userName: 'ada' } }, operation]),
      );
      expect(res.statusCode, JSON.stringify(operation)).toBe(400);
      expect(res.json().schemas).toEqual([SCIM_ERROR_SCHEMA]);
    }
    expect(await matching('userName eq "ada"')).toEqual([]);
  });

  it('answers 413 over the operation limit and over the payload limit', async () => {
    const many = Array.from({ length: SCIM_BULK_MAX_OPERATIONS + 1 }, (_, index) => ({
      method: 'POST',
      path: '/Users',
      bulkId: `u${index}`,
      data: { userName: `user-${index}` },
    }));
    const tooMany = await scim('POST', '/Bulk', bulk(many));
    expect(tooMany.statusCode).toBe(413);
    expect(tooMany.json().status).toBe('413');

    const tooLarge = await scim(
      'POST',
      '/Bulk',
      bulk([
        {
          method: 'POST',
          path: '/Users',
          bulkId: 'big',
          data: { userName: 'big', displayName: 'x'.repeat(SCIM_BULK_MAX_PAYLOAD_SIZE) },
        },
      ]),
    );
    expect(tooLarge.statusCode).toBe(413);
    expect(await matching('userName sw "user-" or userName eq "big"')).toEqual([]);
  });

  it('refuses a token that cannot write, and one that is missing', async () => {
    const body = bulk([{ method: 'POST', path: '/Users', bulkId: 'a', data: { userName: 'ada' } }]);

    expect((await scim('POST', '/Bulk', body, {}, readOnlyToken)).statusCode).toBe(403);
    const anonymous = await ctx.app.inject({
      method: 'POST',
      url: '/scim/v2/Bulk',
      headers: { host: TEST_HOST },
      payload: body,
    });
    expect(anonymous.statusCode).toBe(401);
    expect(await matching('userName eq "ada"')).toEqual([]);
  });

  it('counts each operation against the rate limit, so bulk is not a way round it', async () => {
    ctx = await buildTestApp({
      env: { AUTH_RATE_LIMIT_MAX: '1', AUTH_RATE_LIMIT_TENANT_MAX: '100' },
    });
    await ctx.app.ready();
    await withTenant(ctx.tenantId, (tx) => createScimSource(tx, { name: 'Entra' }));
    token = await tokenFor([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE], 'limited');

    const res = await scim(
      'POST',
      '/Bulk',
      bulk(
        Array.from({ length: 70 }, (_, index) => ({
          method: 'POST',
          path: '/Users',
          bulkId: `u${index}`,
          data: { userName: `user-${index}` },
        })),
      ),
    );

    const statuses = res.json().Operations.map((op: { status: string }) => op.status);
    expect(statuses[0]).toBe('201');
    expect(statuses.at(-1)).toBe('429');
  });
});

describe('welcome email', () => {
  it('is not sent for an account created over SCIM, alone or in a bulk request', async () => {
    await withTenant(ctx.tenantId, async (tx) => {
      await tx.tenant.update({ where: { id: ctx.tenantId }, data: { welcomeEmailEnabled: true } });
      for (const [externalId, givenName] of [['hr-1', 'Ada'], ['hr-2', 'Bob']] as const) {
        await createPersonRecord(tx, {
          givenName,
          familyName: 'Doe',
          externalId,
          personalEmail: `${givenName.toLowerCase()}.private@mail.test`,
        });
      }
    });
    const user = (userName: string, externalId: string, givenName: string) => ({
      schemas: [SCIM_USER_SCHEMA],
      userName,
      externalId,
      name: { givenName, familyName: 'Doe' },
    });

    const single = await scim('POST', '/Users', user('ada', 'hr-1', 'Ada'));
    const bulk = await scim('POST', '/Bulk', {
      schemas: [SCIM_BULK_REQUEST_SCHEMA],
      Operations: [{ method: 'POST', path: '/Users', bulkId: 'b', data: user('bob', 'hr-2', 'Bob') }],
    });
    await notificationsSettled();

    expect(single.statusCode, single.payload).toBe(201);
    expect(bulk.json().Operations[0].status).toBe('201');
    const linked = await withTenant(ctx.tenantId, (tx) =>
      tx.user.findMany({ where: { login: { in: ['ada', 'bob'] } }, select: { personId: true } }),
    );
    expect(linked.every((row) => row.personId !== null)).toBe(true);
    expect(ctx.mail.sent).toEqual([]);
    const welcomes = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.count({ where: { action: { startsWith: 'user.welcome' } } }),
    );
    expect(welcomes).toBe(0);
  });
});

describe('discovery says what is supported', () => {
  it('reports bulk with its limits, sort and etag as supported', async () => {
    const body = (await scim('GET', '/ServiceProviderConfig')).json();

    expect(body.bulk).toEqual({
      supported: true,
      maxOperations: SCIM_BULK_MAX_OPERATIONS,
      maxPayloadSize: SCIM_BULK_MAX_PAYLOAD_SIZE,
    });
    expect(body.sort.supported).toBe(true);
    expect(body.etag.supported).toBe(true);
    expect(body.filter.supported).toBe(true);
    expect(body.changePassword.supported).toBe(false);
  });

  it('serves one schema and one resource type by id', async () => {
    const user = await scim('GET', `/Schemas/${SCIM_USER_SCHEMA}`);
    expect(user.statusCode).toBe(200);
    expect(user.json().id).toBe(SCIM_USER_SCHEMA);
    const emails = user.json().attributes.find((a: { name: string }) => a.name === 'emails');
    expect(emails.subAttributes.map((a: { name: string }) => a.name)).toEqual([
      'value',
      'type',
      'primary',
    ]);

    expect((await scim('GET', '/ResourceTypes/Group')).json().endpoint).toBe('/Groups');
    expect((await scim('GET', '/Schemas/urn:nope')).statusCode).toBe(404);
    expect((await scim('GET', '/ResourceTypes/Device')).statusCode).toBe(404);
  });

  it('answers 403 to a filter on a discovery endpoint', async () => {
    for (const path of ['/Schemas', '/ResourceTypes', '/ServiceProviderConfig']) {
      expect((await scim('GET', `${path}?filter=${encodeURIComponent('name eq "User"')}`)).statusCode)
        .toBe(403);
    }
  });

  it('answers 501 for /Me, which is not supported', async () => {
    for (const method of ['GET', 'PATCH', 'DELETE'] as const) {
      const res = await scim(method, '/Me', method === 'PATCH' ? patch({ op: 'remove', path: 'x' }) : undefined);
      expect(res.statusCode, method).toBe(501);
      expect(res.json().schemas).toEqual([SCIM_ERROR_SCHEMA]);
    }
    expect((await scim('GET', '/Nope')).statusCode).toBe(404);
  });

  it('answers 404, not 500, for an id that is not a UUID', async () => {
    for (const path of ['/Users/abc', '/Groups/abc']) {
      expect((await scim('GET', path)).statusCode, path).toBe(404);
      expect((await scim('DELETE', path)).statusCode, path).toBe(404);
    }
  });
});
