import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  assignRole,
  createPersonSource,
  localMasterKeyProvider,
  setPersonMappings,
  createRole,
  createUser,
  hashPassword,
  setPasswordHash,
  type Permission,
} from '@syntra/core';
import { buildTestApp } from '../../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;

const PASSWORD = 'a-long-enough-password';

/**
 * Hashed once for the whole file, outside every transaction.
 *
 * There is no helper that takes a plaintext and a transaction any more:
 * Argon2id is deliberately expensive and has no business inside Prisma's
 * 5000 ms budget, so `setPasswordHash` takes a hash and the hashing is the
 * caller's to place. Hashing once per file rather than once per test is the
 * same decision made cheaply.
 */
const PASSWORD_HASH = await hashPassword(PASSWORD);

const HEADER =
  'externalId,givenName,familyName,businessEmail,sequence,isPrimary,startDate,endDate,jobTitle,department';

async function seedAdmin(permissions: Permission[]) {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, {
      login: 'admin',
      email: 'admin@acme.test',
      displayName: 'Admin',
    });
    await setPasswordHash(tx, user.id, PASSWORD_HASH);
    const role = await createRole(tx, 'Custom', permissions);
    await assignRole(tx, user.id, role.id);
    return user;
  });
}

async function adminCookie() {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login: 'admin', password: PASSWORD },
  });
  const token = res.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${token}` },
    payload: { password: PASSWORD },
  });
  return `syntra_session=${up.cookies.find((c) => c.name === 'syntra_session')!.value}`;
}

const post = (url: string, cookie: string, payload: unknown) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { host: ctx.host, cookie },
    payload: payload as object,
  });

const get = (url: string, cookie: string) =>
  ctx.app.inject({ method: 'GET', url, headers: { host: ctx.host, cookie } });

const patch = (url: string, cookie: string, payload: unknown) =>
  ctx.app.inject({
    method: 'PATCH',
    url,
    headers: { host: ctx.host, cookie },
    payload: payload as object,
  });

const BOTH: Permission[] = [
  PERMISSIONS.IDENTITY_READ,
  PERMISSIONS.IDENTITY_WRITE,
];

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
});

describe('person administration', () => {
  it('omits personal email from list and detail without sensitive-read authority', async () => {
    await seedAdmin([PERMISSIONS.IDENTITY_READ]);
    const cookie = await adminCookie();
    const person = await withTenant(ctx.tenantId, (tx) => tx.person.create({
      data: {
        tenantId: ctx.tenantId,
        givenName: 'Private',
        familyName: 'Person',
        personalEmail: 'home@example.test',
      },
    }));

    const list = await get('/api/admin/persons', cookie);
    const detail = await get(`/api/admin/persons/${person.id}`, cookie);

    expect(list.json().persons[0]).not.toHaveProperty('personalEmail');
    expect(detail.json()).not.toHaveProperty('personalEmail');
  });

  it('returns personal email only with sensitive-read authority', async () => {
    await seedAdmin([PERMISSIONS.IDENTITY_READ, PERMISSIONS.IDENTITY_SENSITIVE_READ]);
    const cookie = await adminCookie();
    const person = await withTenant(ctx.tenantId, (tx) => tx.person.create({
      data: {
        tenantId: ctx.tenantId,
        givenName: 'Private',
        familyName: 'Person',
        personalEmail: 'home@example.test',
      },
    }));

    const list = await get('/api/admin/persons', cookie);
    const detail = await get(`/api/admin/persons/${person.id}`, cookie);

    expect(list.json().persons[0].personalEmail).toBe('home@example.test');
    expect(detail.json().personalEmail).toBe('home@example.test');
  });

  it('creates a person', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Jo',
      familyName: 'Doe',
      externalId: 'E1',
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().givenName).toBe('Jo');

    const again = await post(`/api/admin/persons/${res.json().id}/reactivate`, cookie, {});
    expect(again.statusCode).toBe(200);
    expect(again.json().status).toBe('active');
  });

  it('rejects a duplicate external id with 409', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const payload = { givenName: 'Jo', familyName: 'Doe', externalId: 'E1' };

    await post('/api/admin/persons', cookie, payload);
    const second = await post('/api/admin/persons', cookie, payload);
    expect(second.statusCode).toBe(409);
  });

  it('shows every contract on the detail view, not only the primary', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Jo',
      familyName: 'Doe',
    });
    const id = person.json().id;

    await post(`/api/admin/persons/${id}/contracts`, cookie, {
      sequence: 1,
      isPrimary: true,
      startDate: '2026-01-01',
      jobTitle: 'Nurse',
    });
    await post(`/api/admin/persons/${id}/contracts`, cookie, {
      sequence: 2,
      startDate: '2026-03-01',
      jobTitle: 'Trainer',
    });

    const detail = await get(`/api/admin/persons/${id}`, cookie);
    expect(detail.json().contracts).toHaveLength(2);
    expect(
      detail.json().contracts.map((c: { jobTitle: string }) => c.jobTitle),
    ).toEqual(['Nurse', 'Trainer']);
  });

  it('refuses a second primary contract with 409 rather than a 500', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Jo',
      familyName: 'Doe',
    });
    const id = person.json().id;

    await post(`/api/admin/persons/${id}/contracts`, cookie, {
      sequence: 1,
      isPrimary: true,
      startDate: '2026-01-01',
    });
    const second = await post(`/api/admin/persons/${id}/contracts`, cookie, {
      sequence: 2,
      isPrimary: true,
      startDate: '2026-01-01',
    });

    expect(second.statusCode).toBe(409);
    expect(second.json().detail).toMatch(/primary contract/i);
  });

  it('rejects a contract whose end date precedes its start date', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Jo', familyName: 'Doe',
    });

    const created = await post(`/api/admin/persons/${person.json().id}/contracts`, cookie, {
      sequence: 1, startDate: '2026-06-02', endDate: '2026-06-01',
    });
    expect(created.statusCode).toBe(400);
    expect(created.json().errors[0].path).toBe('endDate');
  });

  it('links a user to a person', async () => {
    const admin = await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_READ]);
    const cookie = await adminCookie();

    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Jo',
      familyName: 'Doe',
    });
    const id = person.json().id;

    const link = await post(`/api/admin/persons/${id}/link-user`, cookie, {
      userId: admin.id,
    });
    expect(link.statusCode).toBe(204);

    const detail = await get(`/api/admin/persons/${id}`, cookie);
    expect(detail.json().users).toHaveLength(1);
    expect(detail.json().users[0].login).toBe('admin');
  });

  it('unlinks a user from a person, and refuses one linked elsewhere', async () => {
    // The way out for an integration's login that got a person record: it
    // must belong to no person before it can be marked a service account.
    const admin = await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await adminCookie();

    const jo = (await post('/api/admin/persons', cookie, { givenName: 'Jo', familyName: 'Doe' })).json().id;
    const sam = (await post('/api/admin/persons', cookie, { givenName: 'Sam', familyName: 'Roe' })).json().id;
    expect((await post(`/api/admin/persons/${jo}/link-user`, cookie, { userId: admin.id })).statusCode).toBe(204);

    const wrong = await post(`/api/admin/persons/${sam}/unlink-user`, cookie, { userId: admin.id });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().type).toContain('not-linked');

    const unlink = await post(`/api/admin/persons/${jo}/unlink-user`, cookie, { userId: admin.id });
    expect(unlink.statusCode).toBe(204);
    expect((await get(`/api/admin/persons/${jo}`, cookie)).json().users).toHaveLength(0);

    const marked = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/admin/users/${admin.id}`,
      headers: { host: ctx.host, cookie },
      payload: { kind: 'service' },
    });
    expect(marked.statusCode).toBe(200);
    expect(marked.json().kind).toBe('service');
  });

  it('returns 404 for a person that does not exist', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const res = await get(
      '/api/admin/persons/00000000-0000-4000-8000-000000000000',
      cookie,
    );
    expect(res.statusCode).toBe(404);
  });
});

describe('CSV import', () => {
  it('imports a valid file', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const res = await post('/api/admin/persons/import', cookie, {
      csv: `${HEADER}\nE1,Jo,Doe,jo@acme.test,1,true,2026-01-01,,Nurse,Care`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ created: 1, updated: 0, errors: [] });
  });

  it('reports the rejected lines alongside what was imported', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const res = await post('/api/admin/persons/import', cookie, {
      csv:
        `${HEADER}\nE1,Jo,Doe,jo@acme.test,1,true,2026-01-01,,Nurse,Care\n` +
        `E2,Sam,Roe,sam@acme.test,x,false,2026-01-01,,Trainer,Care`,
    });

    // A partial import that silently drops rows is the worst outcome for an
    // identity system: the operator must see exactly what did not land.
    expect(res.statusCode).toBe(200);
    expect(res.json().created).toBe(1);
    expect(res.json().errors).toEqual([
      { line: 3, message: 'sequence is not an integer' },
    ]);
  });

  it('refuses a file with nothing usable in it', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const res = await post('/api/admin/persons/import', cookie, {
      csv: 'givenName,familyName\nJo,Doe',
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().type).toBe('https://syntra.dev/problems/csv-invalid');
    expect(res.json().errors.length).toBeGreaterThan(0);
  });

  it('is idempotent when the same file is imported twice', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const csv = `${HEADER}\nE1,Jo,Doe,jo@acme.test,1,true,2026-01-01,,Nurse,Care`;

    await post('/api/admin/persons/import', cookie, { csv });
    const second = await post('/api/admin/persons/import', cookie, { csv });

    expect(second.json()).toMatchObject({ created: 0, updated: 1 });
    const list = await get('/api/admin/persons', cookie);
    expect(list.json().persons).toHaveLength(1);
  });

  it('refuses to import with only identity.read', async () => {
    await seedAdmin([PERMISSIONS.IDENTITY_READ]);
    const cookie = await adminCookie();

    const res = await post('/api/admin/persons/import', cookie, {
      csv: `${HEADER}\nE1,Jo,Doe,jo@acme.test,1,true,2026-01-01,,Nurse,Care`,
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('assigning a person to an org unit', () => {
  // PATCH /persons/:id is gated on DIRECTORY_WRITE, not IDENTITY_WRITE, and
  // reading the unit list needs DIRECTORY_READ.
  const CAN: Permission[] = [
    ...BOTH,
    PERMISSIONS.DIRECTORY_READ,
    PERMISSIONS.DIRECTORY_WRITE,
  ];

  const seedUnit = () =>
    withTenant(ctx.tenantId, (tx) =>
      tx.orgUnit
        .create({ data: { tenantId: ctx.tenantId, name: 'Sales' } })
        .then((u) => u.id),
    );

  it('assigns and then clears the assignment', async () => {
    await seedAdmin(CAN);
    const cookie = await adminCookie();
    const orgUnitId = await seedUnit();
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Jo',
      familyName: 'Doe',
    });
    const personId = person.json().id;

    const assigned = await patch(`/api/admin/persons/${personId}`, cookie, {
      orgUnitId,
    });
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json().orgUnitId).toBe(orgUnitId);

    // An explicit null clears it and sends this person back to the template.
    // Omitting the field would leave the assignment alone, which is why the
    // schema distinguishes the two.
    const cleared = await patch(`/api/admin/persons/${personId}`, cookie, {
      orgUnitId: null,
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().orgUnitId).toBeNull();
  });

  it('leaves the assignment alone when the field is omitted', async () => {
    await seedAdmin(CAN);
    const cookie = await adminCookie();
    const orgUnitId = await seedUnit();
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Jo',
      familyName: 'Doe',
    });
    const personId = person.json().id;
    await patch(`/api/admin/persons/${personId}`, cookie, { orgUnitId });

    const renamed = await patch(`/api/admin/persons/${personId}`, cookie, {
      givenName: 'Joanna',
    });

    expect(renamed.json().orgUnitId).toBe(orgUnitId);
  });

  it('refuses an org unit id that is not a uuid', async () => {
    await seedAdmin(CAN);
    const cookie = await adminCookie();
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Jo',
      familyName: 'Doe',
    });

    const res = await patch(`/api/admin/persons/${person.json().id}`, cookie, {
      orgUnitId: 'Sales',
    });

    expect(res.statusCode).toBe(400);
  });
});

/**
 * Correcting a contract, rather than adding a second one that says something
 * different about the person.
 */
describe('PATCH /api/admin/persons/:id/contracts/:sequence', () => {
  /** A person holding one primary contract, returned as their id. */
  async function personWithContract(cookie: string, contract: object = {}) {
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
    });
    const id = person.json().id;
    await post(`/api/admin/persons/${id}/contracts`, cookie, {
      sequence: 1,
      isPrimary: true,
      startDate: '2026-01-01',
      ...contract,
    });
    return id;
  }

  it('corrects a contract in place', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const id = await personWithContract(cookie, { department: 'Slaes' });

    const res = await patch(`/api/admin/persons/${id}/contracts/1`, cookie, {
      department: 'Sales',
      jobTitle: 'Account Executive',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().department).toBe('Sales');
    expect(res.json().jobTitle).toBe('Account Executive');
    // Untouched fields survive a partial patch.
    expect(res.json().isPrimary).toBe(true);
  });

  it('clears a field with null', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const id = await personWithContract(cookie, { jobTitle: 'Temp' });

    const res = await patch(`/api/admin/persons/${id}/contracts/1`, cookie, {
      jobTitle: null,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().jobTitle).toBeNull();
  });

  it('demotes the incumbent when a second contract is promoted to primary', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const id = await personWithContract(cookie);
    await post(`/api/admin/persons/${id}/contracts`, cookie, {
      sequence: 2,
      isPrimary: false,
      startDate: '2026-02-01',
    });

    await patch(`/api/admin/persons/${id}/contracts/2`, cookie, {
      isPrimary: true,
    });

    const detail = await get(`/api/admin/persons/${id}`, cookie);
    const contracts = detail.json().contracts as {
      sequence: number;
      isPrimary: boolean;
    }[];
    // Two primary contracts would make `resolveContractForMapping` return
    // whichever the planner reached first, which is a claim mapping that
    // changes on its own.
    expect(contracts.find((c) => c.sequence === 1)!.isPrimary).toBe(false);
    expect(contracts.find((c) => c.sequence === 2)!.isPrimary).toBe(true);
  });

  it('refuses a patch with nothing in it', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const id = await personWithContract(cookie);

    const res = await patch(`/api/admin/persons/${id}/contracts/1`, cookie, {});

    expect(res.statusCode).toBe(400);
  });

  it('404s for a sequence this person does not hold', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const id = await personWithContract(cookie);

    const res = await patch(`/api/admin/persons/${id}/contracts/9`, cookie, {
      jobTitle: 'Ghost',
    });

    expect(res.statusCode).toBe(404);
  });

  it('refuses a caller without identity.write', async () => {
    await seedAdmin([PERMISSIONS.IDENTITY_READ]);
    const cookie = await adminCookie();

    const res = await patch(
      `/api/admin/persons/${crypto.randomUUID()}/contracts/1`,
      cookie,
      { jobTitle: 'Nope' },
    );

    expect(res.statusCode).toBe(403);
  });
});

/**
 * The unit chosen while onboarding somebody actually reaches them.
 *
 * The form has sent `orgUnitId` since it was written; the schema never
 * accepted it, so Zod stripped it on every request and `createPerson` never
 * saw one. The field asked which unit somebody belonged to, said in as many
 * words that it decided where their account would land, and dropped the
 * answer — so everybody onboarded through it fell to the fallback container.
 */
describe('placing a person while creating them', () => {
  it('records the org unit the request carried', async () => {
    await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await adminCookie();
    const unit = await post('/api/admin/org-units', cookie, { name: 'Sales' });

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      orgUnitId: unit.json().id,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().orgUnitId).toBe(unit.json().id);
  });

  it('leaves the unit null when none was chosen', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Sam',
      familyName: 'Roe',
    });

    // Null sends them to the template rather than to a unit nobody picked.
    expect(res.json().orgUnitId).toBeNull();
  });
});

/**
 * Creating somebody who looks like somebody already here.
 *
 * A warning and not a refusal: two real people share a name, and two people
 * cannot be merged afterwards — which is why the question is asked before.
 */
describe('duplicate people', () => {
  it('warns about a namesake, case-insensitively', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
    });

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'maya',
      familyName: 'OKAFOR',
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().type).toMatch(/possible-duplicate/);
    expect(res.json().candidates).toHaveLength(1);
    expect(res.json().candidates[0]).toMatchObject({ givenName: 'Maya' });
  });

  it('does not take M_ya O% for a namesake of Maya Okafor', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor' });

    const res = await post('/api/admin/persons', cookie, { givenName: 'M_ya', familyName: 'O%' });

    expect(res.statusCode).toBe(201);
  });

  it('refuses a shared work email under a different name, even when confirmed', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      businessEmail: 'm@acme.test',
    });

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Different',
      familyName: 'Name',
      businessEmail: 'M@acme.test',
      allowDuplicate: true,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().type).toBe('https://syntra.dev/problems/email-in-use');
    expect(res.json().detail).toBe('Maya Okafor already has M@acme.test.');
    expect(res.json().errors).toEqual([
      { path: 'businessEmail', message: 'Maya Okafor already has M@acme.test.' },
    ]);
  });

  it('creates anyway when confirmed', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
    });

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      allowDuplicate: true,
    });

    expect(res.statusCode).toBe(201);
  });

  it('does not warn about an inactive namesake', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const first = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
    });
    await post(`/api/admin/persons/${first.json().id}/deactivate`, cookie, {
      reason: 'left the company',
    });

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
    });

    // Their replacement is not a duplicate of them.
    expect(res.statusCode).toBe(201);
  });

  it('does not warn on a different person entirely', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      businessEmail: 'm@acme.test',
    });

    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Sam',
      familyName: 'Roe',
      businessEmail: 's@acme.test',
    });

    expect(res.statusCode).toBe(201);
  });
});

/**
 * One business email per person, and the person's logins use it.
 */
describe('business email', () => {
  const CAN: Permission[] = [
    ...BOTH,
    PERMISSIONS.DIRECTORY_READ,
    PERMISSIONS.DIRECTORY_WRITE,
  ];

  it('refuses an update to an address another person has, case-insensitively', async () => {
    await seedAdmin(CAN);
    const cookie = await adminCookie();
    await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor', businessEmail: 'maya@acme.test' });
    const sam = (await post('/api/admin/persons', cookie, { givenName: 'Sam', familyName: 'Roe', businessEmail: 'sam@acme.test' })).json().id;

    const res = await patch(`/api/admin/persons/${sam}`, cookie, { businessEmail: 'MAYA@acme.test' });

    expect(res.statusCode).toBe(409);
    expect(res.json().type).toBe('https://syntra.dev/problems/email-in-use');
    expect(res.json().errors[0].path).toBe('businessEmail');
    expect(res.json().detail).toBe('Maya Okafor already has MAYA@acme.test.');
    expect((await get(`/api/admin/persons/${sam}`, cookie)).json().businessEmail).toBe('sam@acme.test');
  });

  it('lets a person keep their own address in another case', async () => {
    await seedAdmin(CAN);
    const cookie = await adminCookie();
    const maya = (await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor', businessEmail: 'maya@acme.test' })).json().id;

    const res = await patch(`/api/admin/persons/${maya}`, cookie, { businessEmail: 'Maya@acme.test' });

    expect(res.statusCode).toBe(200);
  });

  it("gives a linked login the person's address and carries a change onto it", async () => {
    const admin = await seedAdmin(CAN);
    const cookie = await adminCookie();
    const maya = (await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor', businessEmail: 'maya@acme.test' })).json().id;

    expect((await post(`/api/admin/persons/${maya}/link-user`, cookie, { userId: admin.id })).statusCode).toBe(204);
    expect((await get(`/api/admin/users/${admin.id}`, cookie)).json().email).toBe('maya@acme.test');

    expect((await patch(`/api/admin/persons/${maya}`, cookie, { businessEmail: 'maya.okafor@acme.test' })).statusCode).toBe(200);
    expect((await get(`/api/admin/users/${admin.id}`, cookie)).json().email).toBe('maya.okafor@acme.test');
  });

  it('refuses a link when another login already has the address', async () => {
    await seedAdmin(CAN);
    const cookie = await adminCookie();
    const maya = (await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor', businessEmail: 'maya@acme.test' })).json().id;
    const { shared, mine } = await withTenant(ctx.tenantId, async (tx) => ({
      shared: await createUser(tx, { login: 'shared', email: 'maya@acme.test', displayName: 'Shared' }),
      mine: await createUser(tx, { login: 'mokafor', email: 'mo@acme.test', displayName: 'Maya' }),
    }));

    const res = await post(`/api/admin/persons/${maya}/link-user`, cookie, { userId: mine.id });

    expect(res.statusCode).toBe(409);
    expect(res.json().type).toBe('https://syntra.dev/problems/email-in-use');
    expect(res.json().holder).toMatchObject({ kind: 'user', id: shared.id, name: 'shared' });
    expect((await get(`/api/admin/users/${mine.id}`, cookie)).json().personId).toBeNull();
  });

  it('refuses an address change that would collide with another login, and changes nothing', async () => {
    const admin = await seedAdmin(CAN);
    const cookie = await adminCookie();
    const maya = (await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor', businessEmail: 'maya@acme.test' })).json().id;
    await post(`/api/admin/persons/${maya}/link-user`, cookie, { userId: admin.id });
    await withTenant(ctx.tenantId, (tx) =>
      createUser(tx, { login: 'shared', email: 'team@acme.test', displayName: 'Shared' }),
    );

    const res = await patch(`/api/admin/persons/${maya}`, cookie, { businessEmail: 'team@acme.test' });

    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toBe('Account shared already has team@acme.test.');
    expect((await get(`/api/admin/persons/${maya}`, cookie)).json().businessEmail).toBe('maya@acme.test');
  });

  it('refuses an email edit on a linked login and says where to change it', async () => {
    const admin = await seedAdmin(CAN);
    const cookie = await adminCookie();
    const maya = (await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor', businessEmail: 'maya@acme.test' })).json().id;
    await post(`/api/admin/persons/${maya}/link-user`, cookie, { userId: admin.id });

    const refused = await patch(`/api/admin/users/${admin.id}/details`, cookie, { email: 'other@acme.test' });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().type).toBe('https://syntra.dev/problems/email-set-by-person');
    expect(refused.json().detail).toBe('admin uses the business email of Maya Okafor. Change it on Maya Okafor.');
    expect(refused.json().errors[0].path).toBe('email');

    const same = await patch(`/api/admin/users/${admin.id}/details`, cookie, { email: 'MAYA@acme.test', displayName: 'Maya O' });
    expect(same.statusCode).toBe(200);
    expect(same.json().email).toBe('maya@acme.test');
  });

  it('skips a CSV row whose address another person has, and imports the rest', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    await post('/api/admin/persons', cookie, { givenName: 'Maya', familyName: 'Okafor', businessEmail: 'maya@acme.test' });

    const res = await post('/api/admin/persons/import', cookie, {
      csv:
        `${HEADER}\nE1,Jo,Doe,Maya@acme.test,1,true,2026-01-01,,Nurse,Care\n` +
        `E2,Sam,Roe,sam@acme.test,1,true,2026-01-01,,Trainer,Care`,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().created).toBe(1);
    expect(res.json().errors).toEqual([
      { line: 2, message: 'E1: Maya Okafor already has Maya@acme.test' },
    ]);
  });
});

describe('a person a source owns', () => {
  const provider = localMasterKeyProvider(Buffer.alloc(32, 7));

  /** A source that maps givenName, and a person it owns. */
  async function sourceOwnedPerson() {
    return withTenant(ctx.tenantId, async (tx) => {
      const source = await createPersonSource(tx, provider, {
        name: 'HR',
        type: 'sftpDelimited',
        feedMode: 'snapshot',
        config: { host: 'hr.test', username: 'u', remotePath: '/f.csv' },
        credential: 'x',
      });
      await setPersonMappings(tx, source.id, [
        {
          recordType: 'person',
          sourceColumn: 'employeeId',
          targetField: 'externalId',
          transform: 'trim',
          isCorrelation: true,
        },
        {
          recordType: 'person',
          sourceColumn: 'firstName',
          targetField: 'givenName',
          transform: 'trim',
          isCorrelation: false,
        },
      ]);
      const person = await tx.person.create({
        data: {
          tenantId: ctx.tenantId,
          givenName: 'Ada',
          familyName: 'Lovelace',
          externalId: 'owned-1',
          sourceId: source.id,
        },
      });
      return { sourceId: source.id, personId: person.id, externalId: 'owned-1' };
    });
  }

  /**
   * A nightly run reverting a hand edit at 02:00 is a different thing from an
   * upload doing it while somebody watches, which is what the old reasoning
   * on this route relied on.
   */
  it('refuses an edit to a field its source maps', async () => {
    await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await adminCookie();
    const { personId } = await sourceOwnedPerson();

    const response = await patch(`/api/admin/persons/${personId}`, cookie, {
      givenName: 'Augusta',
    });
    expect(response.statusCode).toBe(409);
    expect(response.json().type).toMatch(/source-owned/);
    expect(response.json().detail).toContain('HR');
  });

  /**
   * Only the mapped fields. familyName is not mapped by this source, so it
   * stays the administrator's to correct.
   */
  it('allows an edit to a field the source does not map', async () => {
    await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await adminCookie();
    const { personId } = await sourceOwnedPerson();

    const response = await patch(`/api/admin/persons/${personId}`, cookie, {
      familyName: 'King',
    });
    expect(response.statusCode).toBe(200);
  });

  it('leaves a hand-made person fully editable', async () => {
    await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await adminCookie();
    const person = await withTenant(ctx.tenantId, (tx) =>
      tx.person.create({
        data: {
          tenantId: ctx.tenantId,
          givenName: 'Hand',
          familyName: 'Made',
          externalId: 'hand-1',
        },
      }),
    );

    const response = await patch(`/api/admin/persons/${person.id}`, cookie, {
      givenName: 'Changed',
    });
    expect(response.statusCode).toBe(200);
  });

  /**
   * Letting an upload overwrite fields a nightly feed reverts tomorrow is
   * worse than refusing, and the refusal names the source.
   */
  it('refuses a CSV row whose externalId belongs to a source-owned person', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    const { externalId } = await sourceOwnedPerson();

    const response = await post('/api/admin/persons/import', cookie, {
      csv: `${HEADER}
${externalId},Ada,Lovelace,ada@acme.test,1,true,2026-01-05,,Analyst,Research`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.created).toBe(0);
    expect(body.updated).toBe(0);
    expect(body.errors[0].message).toMatch(/owned by the person source "HR"/);
  });

  it('still imports rows that clash with nobody', async () => {
    await seedAdmin(BOTH);
    const cookie = await adminCookie();
    await sourceOwnedPerson();

    const response = await post('/api/admin/persons/import', cookie, {
      csv: `${HEADER}
new-1,Grace,Hopper,grace@acme.test,1,true,2026-01-05,,Engineer,Engineering`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().created).toBe(1);
  });
});
