import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  PERMISSIONS,
  assignRole,
  createGroup,
  createOrgUnit,
  createPerson,
  createRole,
  createUser,
  hashPassword,
  issueApiToken,
  setPasswordHash,
  type Permission,
} from '@syntra/core';
import { notificationsSettled } from '@syntra/core';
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


async function seedAdmin(permissions: Permission[]) {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, {
      login: 'admin',
      email: 'admin@acme.test',
      displayName: 'Admin',
    });
    await setPasswordHash(tx, user.id, PASSWORD_HASH);
    if (permissions.length > 0) {
      const role = await createRole(tx, 'Custom', permissions);
      await assignRole(tx, user.id, role.id);
    }
    return user;
  });
}

/** Logs in and, when asked, elevates. Returns a Cookie header value. */
async function authCookie(scope: 'portal' | 'admin') {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login: 'admin', password: PASSWORD },
  });
  let token = res.cookies.find((c) => c.name === 'syntra_session')!.value;

  if (scope === 'admin') {
    const up = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/elevate',
      headers: { host: ctx.host, cookie: `syntra_session=${token}` },
      payload: { password: PASSWORD },
    });
    token = up.cookies.find((c) => c.name === 'syntra_session')!.value;
  }
  return `syntra_session=${token}`;
}

const get = (url: string, cookie: string) =>
  ctx.app.inject({ method: 'GET', url, headers: { host: ctx.host, cookie } });

const post = (url: string, cookie: string, payload: unknown) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: { host: ctx.host, cookie },
    payload: payload as object,
  });

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
});

describe('admin session separation', () => {
  it('rejects a portal session on an admin route', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('portal');

    const res = await get('/api/admin/users', cookie);

    // The permission is held; the session scope is not sufficient.
    expect(res.statusCode).toBe(403);
    expect(res.json().type).toBe(
      'https://syntra.dev/problems/admin-session-required',
    );
  });

  it('rejects an anonymous caller', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { host: ctx.host },
    });
    expect(res.statusCode).toBe(401);
  });
});

/**
 * Offboarding is the whole point of a status column, and until this suite
 * existed nothing asserted that it reached a session already in flight.
 * `authorize.test.ts` covers the inactive principal, which made the property
 * look covered: it proves a deactivated user cannot *start* anything. It says
 * nothing about the session they are already holding, and the session is what
 * an administrator uses to write.
 *
 * Asserted at the requireSession layer rather than in a unit test, because
 * requireSession is what every admin route actually stands behind.
 */
describe('a deactivated user and a session already in flight', () => {
  /** Flips the status column only, leaving every session row untouched. */
  const disableWithoutRevoking = (id: string) =>
    withTenant(ctx.tenantId, (tx) =>
      tx.user.update({
        where: { id },
        data: { status: 'inactive', statusReason: 'left the company' },
      }),
    );

  it('refuses a privileged write the moment the administrator is deactivated', async () => {
    const admin = await seedAdmin([...OWNER_PERMISSIONS]);
    const cookie = await authCookie('admin');

    // The session works, and it can write.
    expect((await get('/api/admin/users', cookie)).statusCode).toBe(200);

    const victim = await withTenant(ctx.tenantId, (tx) =>
      createUser(tx, {
        login: 'other',
        email: 'other@acme.test',
        displayName: 'Other',
      }),
    );
    const removed = await post(
      `/api/admin/users/${admin.id}/deactivate`,
      cookie,
      { reason: 'left the company' },
    );
    expect(removed.statusCode).toBe(200);

    // Same cookie, well inside its two-hour lifetime.
    expect((await get('/api/admin/users', cookie)).statusCode).toBe(401);
    const write = await post('/api/admin/policy/rules', cookie, {
      name: 'anything',
      outcome: 'deny',
    });
    expect(write.statusCode).toBe(401);
    expect(write.json().type).toBe(
      'https://syntra.dev/problems/unauthenticated',
    );

    // And they cannot deactivate anybody else on the way out either.
    const collateral = await post(
      `/api/admin/users/${victim.id}/deactivate`,
      cookie,
      { reason: 'spite' },
    );
    expect(collateral.statusCode).toBe(401);
  });

  it('refuses a session that predates the revoking deactivation', async () => {
    const admin = await seedAdmin([...OWNER_PERMISSIONS]);
    const cookie = await authCookie('admin');
    expect((await get('/api/admin/users', cookie)).statusCode).toBe(200);

    // No revocation: this is the session issued by a path that forgot, or one
    // created before deactivateUser learned to revoke. resolveSession is the
    // half that has to catch it, and this is the test that says so.
    await disableWithoutRevoking(admin.id);

    expect((await get('/api/admin/users', cookie)).statusCode).toBe(401);
    expect(
      (
        await post('/api/admin/policy/rules', cookie, {
          name: 'anything',
          outcome: 'deny',
        })
      ).statusCode,
    ).toBe(401);
  });

  it('refuses a deactivated portal user their own session too', async () => {
    const user = await withTenant(ctx.tenantId, async (tx) => {
      const created = await createUser(tx, {
        login: 'jdoe',
        email: 'j@acme.test',
        displayName: 'Jo Doe',
      });
      await setPasswordHash(tx, created.id, PASSWORD_HASH);
      return created;
    });

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host: ctx.host },
      payload: { login: 'jdoe', password: PASSWORD },
    });
    const cookie = `syntra_session=${res.cookies.find((c) => c.name === 'syntra_session')!.value}`;
    expect((await get('/api/auth/session', cookie)).statusCode).toBe(200);

    await disableWithoutRevoking(user.id);

    expect((await get('/api/auth/session', cookie)).statusCode).toBe(401);
    expect((await get('/api/portal/applications', cookie)).statusCode).toBe(401);
  });
});

describe('permission enforcement', () => {
  it('allows a read with directory.read', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await get('/api/admin/users', cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().users).toHaveLength(1);
  });

  it('refuses a write when only directory.read is held', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await post('/api/admin/users', cookie, {
      login: 'new',
      email: 'n@acme.test',
      displayName: 'New',
    });

    expect(res.statusCode).toBe(403);
    expect(res.json().type).toBe('https://syntra.dev/problems/forbidden');
  });

  it('refuses a read when an unrelated permission is held', async () => {
    await seedAdmin([PERMISSIONS.SECRETS_WRITE]);
    const cookie = await authCookie('admin');

    const res = await get('/api/admin/users', cookie);
    expect(res.statusCode).toBe(403);
  });
});

describe('user administration', () => {
  const bothPermissions: Permission[] = [
    PERMISSIONS.DIRECTORY_READ,
    PERMISSIONS.DIRECTORY_WRITE,
  ];

  it('creates a user and records an audit event in the same transaction', async () => {
    await seedAdmin(bothPermissions);
    const cookie = await authCookie('admin');

    const res = await post('/api/admin/users', cookie, {
      login: 'new',
      email: 'n@acme.test',
      displayName: 'New',
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().login).toBe('new');

    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'user.create' } }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.targetId).toBe(res.json().id);
  });

  it('rejects a duplicate login with 409 and writes no audit event', async () => {
    await seedAdmin(bothPermissions);
    const cookie = await authCookie('admin');
    const payload = { login: 'new', email: 'n@acme.test', displayName: 'New' };

    await post('/api/admin/users', cookie, payload);
    const second = await post('/api/admin/users', cookie, payload);

    expect(second.statusCode).toBe(409);
    expect(second.json().type).toBe('https://syntra.dev/problems/conflict');

    // The failed attempt rolled back with its would-be audit entry.
    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'user.create' } }),
    );
    expect(events).toHaveLength(1);
  });

  it('rejects an invalid email with 400', async () => {
    await seedAdmin(bothPermissions);
    const cookie = await authCookie('admin');

    const res = await post('/api/admin/users', cookie, {
      login: 'new',
      email: 'not-an-email',
      displayName: 'New',
    });
    expect(res.statusCode).toBe(400);
  });

  it('deactivates rather than deletes', async () => {
    await seedAdmin(bothPermissions);
    const cookie = await authCookie('admin');

    const created = await post('/api/admin/users', cookie, {
      login: 'new',
      email: 'n@acme.test',
      displayName: 'New',
    });
    const id = created.json().id;

    const off = await post(`/api/admin/users/${id}/deactivate`, cookie, {
      reason: 'left the company',
    });
    expect(off.statusCode).toBe(200);

    const list = await get('/api/admin/users', cookie);
    const found = list
      .json()
      .users.find((u: { id: string }) => u.id === id);
    expect(found.status).toBe('inactive');
    expect(found.statusReason).toBe('left the company');

    const unlocked = await post(`/api/admin/users/${id}/unlock`, cookie, {});
    expect(unlocked.statusCode).toBe(200);
    const on = await post(`/api/admin/users/${id}/reactivate`, cookie, {});
    expect(on.statusCode).toBe(200);
    expect(on.json().status).toBe('active');
  });

  it('filters by status', async () => {
    await seedAdmin(bothPermissions);
    const cookie = await authCookie('admin');

    const created = await post('/api/admin/users', cookie, {
      login: 'new',
      email: 'n@acme.test',
      displayName: 'New',
    });
    await post(`/api/admin/users/${created.json().id}/deactivate`, cookie, {
      reason: 'left',
    });

    const active = await get('/api/admin/users?status=active', cookie);
    expect(
      active.json().users.map((u: { login: string }) => u.login),
    ).toEqual(['admin']);
  });

  it('returns 404 deactivating a user that does not exist', async () => {
    await seedAdmin(bothPermissions);
    const cookie = await authCookie('admin');

    const res = await post(
      '/api/admin/users/00000000-0000-4000-8000-000000000000/deactivate',
      cookie,
      { reason: 'nobody' },
    );
    expect(res.statusCode).toBe(404);
  });
});

describe('group administration', () => {
  const permissions: Permission[] = [
    PERMISSIONS.DIRECTORY_READ,
    PERMISSIONS.DIRECTORY_WRITE,
  ];

  it('adds and removes a member', async () => {
    const admin = await seedAdmin(permissions);
    const cookie = await authCookie('admin');

    const group = await post('/api/admin/groups', cookie, { name: 'Nurses' });
    expect(group.statusCode).toBe(201);
    const groupId = group.json().id;

    const add = await ctx.app.inject({
      method: 'POST',
      url: `/api/admin/groups/${groupId}/members/${admin.id}`,
      headers: { host: ctx.host, cookie },
    });
    expect(add.statusCode).toBe(204);

    const members = await get(`/api/admin/groups/${groupId}/members`, cookie);
    expect(members.json().users).toHaveLength(1);

    const remove = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/admin/groups/${groupId}/members/${admin.id}`,
      headers: { host: ctx.host, cookie },
    });
    expect(remove.statusCode).toBe(204);

    const after = await get(`/api/admin/groups/${groupId}/members`, cookie);
    expect(after.json().users).toEqual([]);
  });

  it('pages the members by display name, with the total', async () => {
    await seedAdmin(permissions);
    const cookie = await authCookie('admin');
    const groupId = (await post('/api/admin/groups', cookie, { name: 'Porters' })).json().id;
    await withTenant(ctx.tenantId, async (tx) => {
      for (const name of ['Cy', 'Al', 'Bo']) {
        const user = await createUser(tx, { login: name.toLowerCase(), email: `${name}@acme.test`, displayName: name });
        await tx.groupMembership.create({ data: { tenantId: ctx.tenantId, groupId, userId: user.id } });
      }
    });

    const first = (await get(`/api/admin/groups/${groupId}/members?pageSize=2`, cookie)).json();
    expect(first).toMatchObject({ total: 3, page: 1, pageSize: 2 });
    expect(first.users.map((u: { displayName: string }) => u.displayName)).toEqual(['Al', 'Bo']);
    const second = (await get(`/api/admin/groups/${groupId}/members?page=2&pageSize=2`, cookie)).json();
    expect(second.users.map((u: { displayName: string }) => u.displayName)).toEqual(['Cy']);
    expect((await get(`/api/admin/groups/${groupId}/members?pageSize=201`, cookie)).statusCode).toBe(400);
  });
});

describe('org unit administration', () => {
  it('creates a unit and nests one beneath it', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const parent = await post('/api/admin/org-units', cookie, {
      name: 'Head Office',
    });
    expect(parent.statusCode).toBe(201);

    const child = await post('/api/admin/org-units', cookie, {
      name: 'Finance',
      parentId: parent.json().id,
    });
    expect(child.statusCode).toBe(201);
    expect(child.json().parentId).toBe(parent.json().id);

    const list = await get('/api/admin/org-units', cookie);
    expect(list.json().orgUnits).toHaveLength(2);
  });
});

/**
 * One account, read on its own.
 *
 * The account screen needs `locked`, the owning source and the person behind
 * the account, and before this the only way to get any of them was
 * `GET /users`, which returns the whole directory. Rendering one row by
 * fetching every row is a page that gets slower for reasons that have nothing
 * to do with the account being looked at.
 */
describe('GET /api/admin/users/:id', () => {
  it('names the org unit app access resolves through, and whether it was inherited', async () => {
    // The account's own unit is empty on a real install; its person's is not.
    // Without this the screen says "no unit" for a login that is plainly
    // getting that unit's applications.
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const { inherited, own } = await withTenant(ctx.tenantId, async (tx) => {
      const it_ = await tx.orgUnit.create({ data: { tenantId: ctx.tenantId, name: 'IT' } });
      const ops = await tx.orgUnit.create({ data: { tenantId: ctx.tenantId, name: 'Ops' } });
      const person = await createPerson(tx, { givenName: 'Maya', familyName: 'Okafor' });
      await tx.person.update({ where: { id: person.id }, data: { orgUnitId: it_.id } });
      const inherited = await createUser(tx, {
        login: 'mokafor',
        email: 'maya@acme.test',
        displayName: 'Maya Okafor',
      });
      const own = await createUser(tx, {
        login: 'mokafor-ops',
        email: 'maya.ops@acme.test',
        displayName: 'Maya Okafor (ops)',
        orgUnitId: ops.id,
      });
      await tx.user.updateMany({
        where: { id: { in: [inherited.id, own.id] } },
        data: { personId: person.id },
      });
      return { inherited, own };
    });

    const a = (await get(`/api/admin/users/${inherited.id}`, cookie)).json();
    expect(a.orgUnitId).toBeNull();
    expect(a.effectiveOrgUnit).toMatchObject({ name: 'IT', source: 'person' });

    const b = (await get(`/api/admin/users/${own.id}`, cookie)).json();
    expect(b.effectiveOrgUnit).toMatchObject({ name: 'Ops', source: 'account' });

    const list = (await get('/api/admin/users?q=mokafor', cookie)).json();
    const byLogin = new Map(
      (list.users as { login: string; effectiveOrgUnit: unknown }[]).map((u) => [
        u.login,
        u.effectiveOrgUnit,
      ]),
    );
    expect(byLogin.get('mokafor')).toMatchObject({ name: 'IT', source: 'person' });
    expect(byLogin.get('mokafor-ops')).toMatchObject({ name: 'Ops', source: 'account' });
  });

  it('returns the account with its lock state and the person behind it', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const { user, person } = await withTenant(ctx.tenantId, async (tx) => {
      const person = await createPerson(tx, {
        givenName: 'Maya',
        familyName: 'Okafor',
      });
      const user = await createUser(tx, {
        login: 'mokafor',
        email: 'maya@acme.test',
        displayName: 'Maya Okafor',
      });
      await tx.user.update({
        where: { id: user.id },
        data: { personId: person.id },
      });
      return { user, person };
    });

    const res = await get(`/api/admin/users/${user.id}`, cookie);
    expect(res.statusCode).toBe(200);

    const body = res.json();
    expect(body.login).toBe('mokafor');
    expect(body.displayName).toBe('Maya Okafor');
    expect(body.status).toBe('active');
    expect(body.sourceId).toBeNull();
    expect(body.passwordSource).toBe('local');
    // Locked is answered rather than omitted: the screen has to decide whether
    // to offer Unlock, and an absent field would read the same as "not locked".
    expect(body.locked).toBe(false);
    // Named, not just referenced. The account screen links back to the person
    // and cannot render "Maya Okafor" from an id alone.
    expect(body.person).toEqual({
      id: person.id,
      givenName: 'Maya',
      familyName: 'Okafor',
      businessEmail: null,
    });
  });

  it('says the account is locked while it is locked out', async () => {
    const admin = await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    await withTenant(ctx.tenantId, (tx) =>
      tx.loginLockout.create({
        data: {
          tenantId: ctx.tenantId,
          userId: admin.id,
          failedCount: 5,
          firstFailedAt: new Date(),
          lastFailedAt: new Date(),
          lockedAt: new Date(),
          lockedUntil: new Date(Date.now() + 60_000),
        },
      }),
    );

    const res = await get(`/api/admin/users/${admin.id}`, cookie);
    expect(res.json().locked).toBe(true);
  });

  it('reports an account with no person as having none', async () => {
    const admin = await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await get(`/api/admin/users/${admin.id}`, cookie);
    expect(res.json().person).toBeNull();
  });

  it('answers 404 for an account that does not exist', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await get(
      '/api/admin/users/00000000-0000-4000-8000-000000000000',
      cookie,
    );
    expect(res.statusCode).toBe(404);
  });

  it('refuses a caller without directory.read', async () => {
    const admin = await seedAdmin([PERMISSIONS.IDENTITY_READ]);
    const cookie = await authCookie('admin');

    const res = await get(`/api/admin/users/${admin.id}`, cookie);
    expect(res.statusCode).toBe(403);
  });
});

/**
 * One group, read on its own.
 *
 * The record screen needs the group's own row -- its name, description, status
 * and the source that may own it -- and the only way to get any of it was
 * `GET /groups`, which returns every group in the tenant. Membership keeps its
 * own endpoint: it reloads on its own after an add or a remove, and folding it
 * in here would mean refetching the group to answer a question about somebody
 * else.
 */
describe('GET /api/admin/groups/:id', () => {
  it('returns the group with its description and status', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const created = await post('/api/admin/groups', cookie, {
      name: 'Ward Nurses',
      description: 'Everyone rostered on a ward',
    });

    const res = await get(`/api/admin/groups/${created.json().id}`, cookie);
    expect(res.statusCode).toBe(200);

    const body = res.json();
    expect(body.id).toBe(created.json().id);
    expect(body.name).toBe('Ward Nurses');
    expect(body.description).toBe('Everyone rostered on a ward');
    expect(body.status).toBe('active');
    // Answered rather than omitted, for the same reason the account record
    // answers it: the screen decides from this whether to offer Edit at all.
    expect(body.sourceId).toBeNull();
  });

  it('keeps the reason a deactivated group was deactivated', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const created = await post('/api/admin/groups', cookie, { name: 'Nurses' });
    await post(`/api/admin/groups/${created.json().id}/deactivate`, cookie, {
      reason: 'ward closed',
    });

    const res = await get(`/api/admin/groups/${created.json().id}`, cookie);
    expect(res.json().status).toBe('inactive');
    expect(res.json().statusReason).toBe('ward closed');
  });

  it('answers 404 for a group that does not exist', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await get(
      '/api/admin/groups/00000000-0000-4000-8000-000000000000',
      cookie,
    );
    expect(res.statusCode).toBe(404);
  });

  it('refuses a caller without directory.read', async () => {
    await seedAdmin([PERMISSIONS.IDENTITY_READ]);
    const cookie = await authCookie('admin');
    const group = await withTenant(ctx.tenantId, (tx) =>
      createGroup(tx, 'Nurses'),
    );

    const res = await get(`/api/admin/groups/${group.id}`, cookie);
    expect(res.statusCode).toBe(403);
  });
});

/**
 * One org unit, read on its own.
 *
 * A unit's record has to answer two questions the list cannot: who is sitting
 * in it, and what is beneath it. Both are the emptiness rule that refuses a
 * delete, and before this the only way to see either was to fetch the whole
 * directory and filter it in the browser -- which is a screen that gets slower
 * for reasons unrelated to the unit being looked at, and which cannot show a
 * parent's name without the tree it came from.
 */
describe('GET /api/admin/org-units/:id', () => {
  it('returns the unit with its parent named, the users in it, and its children', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const { head, finance, payroll, member } = await withTenant(
      ctx.tenantId,
      async (tx) => {
        const head = await createOrgUnit(tx, 'Head Office');
        const finance = await createOrgUnit(tx, 'Finance', head.id);
        const payroll = await createOrgUnit(tx, 'Payroll', finance.id);
        const member = await createUser(tx, {
          login: 'mokafor',
          email: 'maya@acme.test',
          displayName: 'Maya Okafor',
          orgUnitId: finance.id,
        });
        return { head, finance, payroll, member };
      },
    );

    const res = await get(`/api/admin/org-units/${finance.id}`, cookie);
    expect(res.statusCode).toBe(200);

    const body = res.json();
    expect(body.id).toBe(finance.id);
    expect(body.name).toBe('Finance');
    expect(body.status).toBe('active');
    expect(body.sourceId).toBeNull();
    // NAMED, not just referenced. The record links up to its parent and cannot
    // render "Head Office" from an id alone.
    expect(body.parent).toEqual({ id: head.id, name: 'Head Office' });
    expect(body.users).toEqual([
      {
        id: member.id,
        login: 'mokafor',
        displayName: 'Maya Okafor',
        status: 'active',
      },
    ]);
    expect(body.children).toEqual([
      { id: payroll.id, name: 'Payroll', status: 'active' },
    ]);
  });

  it('reports an empty top-level unit as empty rather than omitting it', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const unit = await withTenant(ctx.tenantId, (tx) =>
      createOrgUnit(tx, 'Head Office'),
    );

    const res = await get(`/api/admin/org-units/${unit.id}`, cookie);
    // Answered, not absent. The record decides from these whether to say the
    // unit is empty, and a missing field reads the same as one nobody looked up.
    expect(res.json().parent).toBeNull();
    expect(res.json().users).toEqual([]);
    expect(res.json().children).toEqual([]);
  });

  it('counts a deactivated user as still occupying the unit', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const unit = await withTenant(ctx.tenantId, async (tx) => {
      const unit = await createOrgUnit(tx, 'Finance');
      const leaver = await createUser(tx, {
        login: 'leaver',
        email: 'leaver@acme.test',
        displayName: 'A Leaver',
        orgUnitId: unit.id,
      });
      await tx.user.update({
        where: { id: leaver.id },
        data: { status: 'inactive' },
      });
      return unit;
    });

    const res = await get(`/api/admin/org-units/${unit.id}`, cookie);
    // The delete refuses while they are there, so the record has to show them.
    // Listing only active users would leave an administrator reading an empty
    // unit and a 409 that disagrees with it.
    expect(res.json().users).toHaveLength(1);
    expect(res.json().users[0].status).toBe('inactive');
  });

  it('answers 404 for a unit that does not exist', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await get(
      '/api/admin/org-units/00000000-0000-4000-8000-000000000000',
      cookie,
    );
    expect(res.statusCode).toBe(404);
  });

  it('refuses a caller without directory.read', async () => {
    await seedAdmin([PERMISSIONS.IDENTITY_READ]);
    const cookie = await authCookie('admin');
    const unit = await withTenant(ctx.tenantId, (tx) =>
      createOrgUnit(tx, 'Finance'),
    );

    const res = await get(`/api/admin/org-units/${unit.id}`, cookie);
    expect(res.statusCode).toBe(403);
  });
});

describe('PATCH /api/admin/users/:id', () => {
  const patch = (url: string, cookie: string, payload: unknown) =>
    ctx.app.inject({
      method: 'PATCH',
      url,
      headers: { host: ctx.host, cookie },
      payload: payload as object,
    });

  it('moves a password upstream and records where it went', async () => {
    const admin = await seedAdmin([
      PERMISSIONS.DIRECTORY_READ,
      PERMISSIONS.DIRECTORY_WRITE,
    ]);
    const cookie = await authCookie('admin');

    const res = await patch(`/api/admin/users/${admin.id}`, cookie, {
      passwordSource: 'upstream',
      passwordSourceHint: 'Entra ID',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      id: admin.id,
      passwordSource: 'upstream',
      passwordSourceHint: 'Entra ID',
      kind: 'person',
    });

    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'user.update' } }),
    );
    expect(events).toHaveLength(1);
  });

  it('refuses the change without directory.write', async () => {
    const admin = await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await patch(`/api/admin/users/${admin.id}`, cookie, {
      passwordSource: 'upstream',
    });
    expect(res.statusCode).toBe(403);
  });

  it('reports an unknown user as not found rather than as a fault', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const res = await patch(
      '/api/admin/users/00000000-0000-4000-8000-000000000000',
      cookie,
      { passwordSource: 'upstream' },
    );
    expect(res.statusCode).toBe(404);
  });
});

/**
 * The link an administrator hands to a joiner who has no password.
 *
 * The route deliberately answers definitely -- 404 for an unknown user, 409
 * for a federated one -- where the anonymous reset endpoint answers uniformly.
 * A caller holding directory.write can already list every user, so there is no
 * account-existence oracle left to protect here.
 */
describe('password setup link', () => {
  it('returns a link an admin can hand over', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const joiner = await withTenant(ctx.tenantId, (tx) =>
      createUser(tx, { login: 'joiner', email: 'joiner@acme.test', displayName: 'Joiner' }),
    );

    const res = await post(`/api/admin/users/${joiner.id}/password-setup`, cookie, {});

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.url).toMatch(/\/reset-password\?token=[A-Za-z0-9_-]+$/);
    expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('refuses a caller without directory.write', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');
    const joiner = await withTenant(ctx.tenantId, (tx) =>
      createUser(tx, { login: 'joiner', email: 'joiner@acme.test', displayName: 'Joiner' }),
    );

    const res = await post(`/api/admin/users/${joiner.id}/password-setup`, cookie, {});

    expect(res.statusCode).toBe(403);
    const count = await withTenant(ctx.tenantId, (tx) => tx.passwordResetToken.count());
    expect(count).toBe(0);
  });

  it('404s an unknown user', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const res = await post(
      '/api/admin/users/00000000-0000-0000-0000-000000000000/password-setup',
      cookie,
      {},
    );

    expect(res.statusCode).toBe(404);
  });

  it('409s a user whose password lives upstream, and names where', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const federated = await withTenant(ctx.tenantId, async (tx) => {
      const u = await createUser(tx, {
        login: 'fed',
        email: 'fed@acme.test',
        displayName: 'Fed',
      });
      return tx.user.update({
        where: { id: u.id },
        data: { passwordSource: 'upstream', passwordSourceHint: 'Entra ID' },
      });
    });

    const res = await post(`/api/admin/users/${federated.id}/password-setup`, cookie, {});

    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toContain('Entra ID');
  });
});

/**
 * The welcome email: the same setup link, mailed to the linked person's
 * personal address when the login is created (if the tenant turned it on) or
 * when an administrator presses Send welcome email (whatever the setting).
 */
describe('welcome email', () => {
  async function personWithPersonalEmail(personalEmail: string | null = 'jo.private@mail.test') {
    return withTenant(ctx.tenantId, (tx) =>
      createPerson(tx, {
        givenName: 'Jo',
        familyName: 'Doe',
        businessEmail: 'jo.doe@acme.test',
        ...(personalEmail ? { personalEmail } : {}),
      }),
    );
  }

  const enable = () =>
    withTenant(ctx.tenantId, (tx) =>
      tx.tenant.update({ where: { id: ctx.tenantId }, data: { welcomeEmailEnabled: true } }),
    );

  const createLogin = (cookie: string, personId: string) =>
    post('/api/admin/users', cookie, {
      login: 'jdoe',
      email: 'jo.doe@acme.test',
      displayName: 'Jo Doe',
      personId,
    });

  it('mails the personal address when a login is created and the tenant has it on', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.IDENTITY_WRITE]);
    const cookie = await authCookie('admin');
    await enable();
    const person = await personWithPersonalEmail();

    const res = await createLogin(cookie, person.id);

    expect(res.statusCode).toBe(201);
    expect(res.json().welcome).toMatchObject({
      sent: true,
      message: "Welcome email sent to jdoe's personal address.",
    });
    await notificationsSettled();
    const sent = ctx.mail.sent.filter((m) => m.to === 'jo.private@mail.test');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/\/reset-password\?token=[A-Za-z0-9_-]+/);
  });

  it('sends nothing and says nothing while the tenant has it off', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.IDENTITY_WRITE]);
    const cookie = await authCookie('admin');
    const person = await personWithPersonalEmail();

    const res = await createLogin(cookie, person.id);

    expect(res.statusCode).toBe(201);
    expect(res.json().welcome).toBeUndefined();
    await notificationsSettled();
    expect(ctx.mail.sent.filter((m) => m.to === 'jo.private@mail.test')).toHaveLength(0);
  });

  it('creates the login and explains when the person has no personal email', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.IDENTITY_WRITE]);
    const cookie = await authCookie('admin');
    await enable();
    const person = await personWithPersonalEmail(null);

    const res = await createLogin(cookie, person.id);

    expect(res.statusCode).toBe(201);
    expect(res.json().welcome).toEqual({
      sent: false,
      reason: 'no_personal_email',
      message: 'The person linked to jdoe has no personal email. Add one on the person.',
    });
  });

  it('sends on request with the setting off, and waits for the mail server', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.IDENTITY_WRITE]);
    const cookie = await authCookie('admin');
    const person = await personWithPersonalEmail();
    const created = (await createLogin(cookie, person.id)).json();

    const res = await post(`/api/admin/users/${created.id}/welcome`, cookie, {});

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ sent: true });
    expect(ctx.mail.sent.filter((m) => m.to === 'jo.private@mail.test')).toHaveLength(1);
  });

  it('409s an account that already has a password, naming the fix', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const admin = await withTenant(ctx.tenantId, (tx) => tx.user.findFirstOrThrow({ where: { login: 'admin' } }));

    const res = await post(`/api/admin/users/${admin.id}/welcome`, cookie, {});

    expect(res.statusCode).toBe(409);
    expect(res.json().type).toContain('welcome-has-password');
    expect(res.json().detail).toBe('admin already has a password. Use Password link to replace it.');
  });

  it('refuses a caller without directory.write', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');
    const admin = await withTenant(ctx.tenantId, (tx) => tx.user.findFirstOrThrow({ where: { login: 'admin' } }));

    const res = await post(`/api/admin/users/${admin.id}/welcome`, cookie, {});

    expect(res.statusCode).toBe(403);
  });

  it('404s an unknown user', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const res = await post('/api/admin/users/00000000-0000-0000-0000-000000000000/welcome', cookie, {});

    expect(res.statusCode).toBe(404);
  });
});

describe('deleting a user', () => {
  const del = (url: string, cookie: string) =>
    ctx.app.inject({ method: 'DELETE', url, headers: { host: ctx.host, cookie } });

  /** A locally managed account with a person behind it. */
  async function seedLocalUser() {
    return withTenant(ctx.tenantId, async (tx) => {
      const person = await tx.person.create({
        data: { tenantId: ctx.tenantId, givenName: 'Maya', familyName: 'Okafor' },
      });
      const user = await createUser(tx, {
        login: 'mokafor',
        email: 'maya@acme.test',
        displayName: 'Maya Okafor',
      });
      await tx.user.update({ where: { id: user.id }, data: { personId: person.id } });
      return { userId: user.id, personId: person.id };
    });
  }

  it('deletes the account and keeps the person', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.DIRECTORY_DELETE]);
    const cookie = await authCookie('admin');
    const { userId, personId } = await seedLocalUser();

    const res = await del(`/api/admin/users/${userId}`, cookie);

    expect(res.statusCode).toBe(204);
    await withTenant(ctx.tenantId, async (tx) => {
      expect(await tx.user.findUnique({ where: { id: userId } })).toBeNull();
      expect(await tx.person.findUnique({ where: { id: personId } })).not.toBeNull();
    });
  });

  it('refuses a caller who may write the directory but not delete from it', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const { userId } = await seedLocalUser();

    const res = await del(`/api/admin/users/${userId}`, cookie);

    // 403, and the account is still there. The separation is the point: this
    // caller can rename the account all day and cannot destroy it.
    expect(res.statusCode).toBe(403);
    await withTenant(ctx.tenantId, (tx) =>
      expect(tx.user.findUnique({ where: { id: userId } })).resolves.not.toBeNull(),
    );
  });

  it('answers 404 for a user that is not there', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.DIRECTORY_DELETE]);
    const cookie = await authCookie('admin');

    const res = await del(
      '/api/admin/users/00000000-0000-4000-8000-000000000000',
      cookie,
    );

    expect(res.statusCode).toBe(404);
  });

  it('explains a source that has not been allowed deletion, rather than 500ing', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_WRITE, PERMISSIONS.DIRECTORY_DELETE]);
    const cookie = await authCookie('admin');
    const { userId } = await seedLocalUser();
    const sourceId = await withTenant(ctx.tenantId, async (tx) => {
      const source = await tx.directorySource.create({
        data: {
          tenantId: ctx.tenantId,
          name: 'Head office AD',
          type: 'ldap',
          config: {},
          secretName: 'unused',
        },
      });
      await tx.user.update({
        where: { id: userId },
        data: { sourceId: source.id, sourceAnchor: 'anchor-1' },
      });
      return source.id;
    });
    expect(sourceId).toBeTruthy();

    const res = await del(`/api/admin/users/${userId}`, cookie);

    // 409, not 403: the caller holds the permission, the CONFIGURATION does
    // not allow the write. And the detail says why deleting only the Syntra
    // row would be worse than refusing.
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toContain('Head office AD');
    await withTenant(ctx.tenantId, (tx) =>
      expect(tx.user.findUnique({ where: { id: userId } })).resolves.not.toBeNull(),
    );
  });
});

/**
 * The two duplicates that are always a mistake, and are therefore refused
 * outright rather than confirmed past. See migration
 * `20260922000000_user_duplicate_guards` for the indexes behind them.
 */
describe('duplicate guards on POST /api/admin/users', () => {
  const patch = (url: string, cookie: string, payload: unknown) =>
    ctx.app.inject({
      method: 'PATCH',
      url,
      headers: { host: ctx.host, cookie },
      payload: payload as object,
    });

  it('refuses a login that differs only in case', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    await post('/api/admin/users', cookie, {
      login: 'jdoe',
      email: 'a@acme.test',
      displayName: 'A',
    });
    const res = await post('/api/admin/users', cookie, {
      login: 'JDoe',
      email: 'b@acme.test',
      displayName: 'B',
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatch(/login already exists/i);
  });

  it('refuses a second local account on one email', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    await post('/api/admin/users', cookie, {
      login: 'a',
      email: 'shared@acme.test',
      displayName: 'A',
    });
    const res = await post('/api/admin/users', cookie, {
      login: 'b',
      email: 'shared@acme.test',
      displayName: 'B',
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatch(/email already in use/i);
  });

  it('refuses an edit that collides with another local account email', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    await post('/api/admin/users', cookie, {
      login: 'a',
      email: 'taken@acme.test',
      displayName: 'A',
    });
    const other = await post('/api/admin/users', cookie, {
      login: 'b',
      email: 'free@acme.test',
      displayName: 'B',
    });

    const res = await patch(
      `/api/admin/users/${other.json().id}/details`,
      cookie,
      { email: 'TAKEN@acme.test' },
    );

    expect(res.statusCode).toBe(409);
  });

  it('lets an account keep its own email through an edit', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const user = await post('/api/admin/users', cookie, {
      login: 'a',
      email: 'mine@acme.test',
      displayName: 'A',
    });

    // The `id: { not: id }` in the guard is what this covers: without it,
    // renaming an account while leaving its address alone would collide with
    // itself and be refused.
    const res = await patch(`/api/admin/users/${user.json().id}/details`, cookie, {
      displayName: 'A Renamed',
      email: 'mine@acme.test',
    });

    expect(res.statusCode).toBe(200);
  });
});

/**
 * Setting a password on somebody's behalf, over HTTP.
 *
 * Guarded like `password-setup` beside it and with no step-up: the two are the
 * same authority over the same account and must not disagree about what it
 * takes to exercise it.
 */
describe('POST /api/admin/users/:id/password', () => {
  async function targetAccount(cookie: string) {
    const created = await post('/api/admin/users', cookie, {
      login: 'target',
      email: 'target@acme.test',
      displayName: 'T',
    });
    return created.json().id as string;
  }

  it('sets a password and reports what it cost', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const id = await targetAccount(cookie);

    const res = await post(`/api/admin/users/${id}/password`, cookie, {
      password: 'a-long-enough-password',
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mustChange: true, sessionsRevoked: 0 });
  });

  it('refuses a weak password with a 422 rather than a 400', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const id = await targetAccount(cookie);

    const res = await post(`/api/admin/users/${id}/password`, cookie, {
      password: 'x',
    });

    // The body parsed and the value was understood and refused. A 400 reads as
    // a malformed request and sends somebody looking at their JSON.
    expect(res.statusCode).toBe(422);
    expect(res.json().type).toMatch(/weak-password/);
  });

  it('sends an upstream account to its provider by name', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const id = await targetAccount(cookie);
    await withTenant(ctx.tenantId, (tx) =>
      tx.user.update({
        where: { id },
        data: { passwordSource: 'upstream', passwordSourceHint: 'Entra ID' },
      }),
    );

    const res = await post(`/api/admin/users/${id}/password`, cookie, {
      password: 'a-long-enough-password',
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatch(/Entra ID/);
  });

  it('404s for an account that is not there', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const res = await post(
      `/api/admin/users/${crypto.randomUUID()}/password`,
      cookie,
      { password: 'a-long-enough-password' },
    );

    expect(res.statusCode).toBe(404);
  });

  it('refuses a caller without directory.write', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');

    const res = await post(
      `/api/admin/users/${crypto.randomUUID()}/password`,
      cookie,
      { password: 'a-long-enough-password' },
    );

    expect(res.statusCode).toBe(403);
  });

  it('never writes the password into the audit log', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const id = await targetAccount(cookie);
    const secret = 'a-long-enough-password';

    await post(`/api/admin/users/${id}/password`, cookie, { password: secret });

    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'user.setPassword' } }),
    );
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain(secret);
  });
});

/**
 * Who a new account is for.
 *
 * Every account created from the Accounts tab used to orphan itself: the form
 * posted here and this route had no `personId` at all.
 */
describe('linking a new account to a person', () => {
  const BOTH: Permission[] = [
    PERMISSIONS.DIRECTORY_READ,
    PERMISSIONS.DIRECTORY_WRITE,
    PERMISSIONS.IDENTITY_READ,
    PERMISSIONS.IDENTITY_WRITE,
  ];

  const newPerson = async (cookie: string, body: Record<string, unknown> = {}) => {
    const res = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      ...body,
    });
    return res.json().id as string;
  };

  const personOf = async (cookie: string, userId: string) => {
    const res = await get(`/api/admin/users/${userId}`, cookie);
    return res.json().person;
  };

  it('links to the person it was given', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie);

    const res = await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'm@acme.test',
      displayName: 'Maya Okafor',
      personId,
    });

    expect(res.statusCode).toBe(201);
    expect(await personOf(cookie, res.json().id)).toMatchObject({ id: personId });
  });

  it('auto-links on a unique work email when no person was named', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie, { businessEmail: 'maya@acme.test' });

    const res = await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'maya@acme.test',
      displayName: 'Maya Okafor',
    });

    expect(await personOf(cookie, res.json().id)).toMatchObject({ id: personId });
  });

  it('records which rule decided an auto-link', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    await newPerson(cookie, { businessEmail: 'maya@acme.test' });

    await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'maya@acme.test',
      displayName: 'Maya Okafor',
    });

    // Never silent. Somebody wondering why an account has a person can read
    // why.
    const event = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findFirst({ where: { action: 'user.autolinked' } }),
    );
    expect(event).not.toBeNull();
  });

  it('does not match when the caller said service account', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    await newPerson(cookie, { businessEmail: 'maya@acme.test' });

    const res = await post('/api/admin/users', cookie, {
      login: 'svc',
      email: 'maya@acme.test',
      displayName: 'Service',
      personId: null,
    });

    // They answered the question. Matching anyway would be answering it again.
    expect(await personOf(cookie, res.json().id)).toBeNull();
  });

  it('does not auto-link to somebody who already has an account', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie, { businessEmail: 'maya@acme.test' });
    await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'first@acme.test',
      displayName: 'M',
      personId,
    });

    const res = await post('/api/admin/users', cookie, {
      login: 'mokafor2',
      email: 'maya@acme.test',
      displayName: 'M',
    });

    // Auto-linking would silently create the second account the warning below
    // exists for, without the warning. Unlinked, the address is refused:
    // mokafor carries it as Maya's login.
    expect(res.statusCode).toBe(409);
    expect(res.json().detail).toMatch(/email already in use/i);
  });

  it("creates a linked account with the person's business email, whatever was typed", async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie, { businessEmail: 'maya@acme.test' });

    const res = await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'm@acme.test',
      displayName: 'Maya Okafor',
      personId,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().email).toBe('maya@acme.test');
  });

  it("lets a person's second account share the address", async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie, { businessEmail: 'maya@acme.test' });
    await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'maya@acme.test',
      displayName: 'Maya Okafor',
      personId,
    });

    const res = await post('/api/admin/users', cookie, {
      login: 'mokafor-admin',
      email: 'maya@acme.test',
      displayName: 'Maya Okafor (admin)',
      personId,
      allowSecondAccount: true,
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().email).toBe('maya@acme.test');
  });

  it('warns before giving one person a second account, and is confirmable', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie, {
      givenName: 'Kaycen',
      familyName: 'Tyre',
    });
    await post('/api/admin/users', cookie, {
      login: 'ktyre',
      email: 'k@acme.test',
      displayName: 'K',
      personId,
    });

    const warned = await post('/api/admin/users', cookie, {
      login: 'ktyre-admin',
      email: 'k2@acme.test',
      displayName: 'K admin',
      personId,
    });

    expect(warned.statusCode).toBe(409);
    expect(warned.json().type).toMatch(/second-account/);
    expect(warned.json().existingAccount).toMatchObject({ login: 'ktyre' });

    const confirmed = await post('/api/admin/users', cookie, {
      login: 'ktyre-admin',
      email: 'k2@acme.test',
      displayName: 'K admin',
      personId,
      allowSecondAccount: true,
    });

    expect(confirmed.statusCode).toBe(201);
  });

  it('does not warn when the existing account is inactive', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie);
    const first = await post('/api/admin/users', cookie, {
      login: 'leaver',
      email: 'l@acme.test',
      displayName: 'L',
      personId,
    });
    await post(`/api/admin/users/${first.json().id}/deactivate`, cookie, {
      reason: 'left the company',
    });

    const res = await post('/api/admin/users', cookie, {
      login: 'replacement',
      email: 'r@acme.test',
      displayName: 'R',
      personId,
    });

    // Replacing a leaver's account is not a duplicate.
    expect(res.statusCode).toBe(201);
  });

  it('404s for a person who is not there', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');

    const res = await post('/api/admin/users', cookie, {
      login: 'x',
      email: 'x@acme.test',
      displayName: 'X',
      personId: crypto.randomUUID(),
    });

    expect(res.statusCode).toBe(404);
  });

  it('403s an explicit person without identity.write', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const res = await post('/api/admin/users', cookie, {
      login: 'x',
      email: 'x@acme.test',
      displayName: 'X',
      personId: crypto.randomUUID(),
    });

    // Linking writes to a Person. A permission boundary is not something a
    // convenience feature gets to step over.
    expect(res.statusCode).toBe(403);
  });

  it('skips the matcher entirely without identity.write', async () => {
    // Seeded directly: creating the person over HTTP would need the very
    // permission this test withholds.
    await withTenant(ctx.tenantId, (tx) =>
      tx.person.create({
        data: {
          tenantId: ctx.tenantId,
          givenName: 'Maya',
          familyName: 'Okafor',
          businessEmail: 'maya@acme.test',
        },
      }),
    );
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const res = await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'maya@acme.test',
      displayName: 'Maya Okafor',
    });

    // Created, and NOT linked. An auto-link is a write to a person.
    expect(res.statusCode).toBe(201);
    expect(await personOf(cookie, res.json().id)).toBeNull();
  });

  it('gives the person the account’s org unit when they have none', async () => {
    await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const personId = await newPerson(cookie);
    const unit = await post('/api/admin/org-units', cookie, { name: 'Sales' });

    await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'm@acme.test',
      displayName: 'M',
      personId,
      orgUnitId: unit.json().id,
    });

    // Person.orgUnitId is what the placement ladder reads. Without this the
    // account has a unit for access and still lands in the fallback container.
    const person = await withTenant(ctx.tenantId, (tx) =>
      tx.person.findUnique({ where: { id: personId } }),
    );
    expect(person!.orgUnitId).toBe(unit.json().id);
  });

  it('leaves a person’s own org unit alone when they already have one', async () => {
    await seedAdmin([...BOTH, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const chosen = await post('/api/admin/org-units', cookie, { name: 'Care' });
    const other = await post('/api/admin/org-units', cookie, { name: 'Sales' });
    const personId = await newPerson(cookie);
    await ctx.app.inject({
      method: 'PATCH',
      url: `/api/admin/persons/${personId}`,
      headers: { host: ctx.host, cookie },
      payload: { orgUnitId: chosen.json().id },
    });

    await post('/api/admin/users', cookie, {
      login: 'mokafor',
      email: 'm@acme.test',
      displayName: 'M',
      personId,
      orgUnitId: other.json().id,
    });

    // Overwriting it from a form whose subject is the ACCOUNT would undo a
    // decision made about the PERSON, and any AccountPlacement protecting a
    // manual move with it.
    const person = await withTenant(ctx.tenantId, (tx) =>
      tx.person.findUnique({ where: { id: personId } }),
    );
    expect(person!.orgUnitId).toBe(chosen.json().id);
  });
});

/**
 * Who an orphaned account might belong to.
 *
 * Offered rather than applied: everything the matcher is not confident about
 * ends up here, which is where a human decides.
 */
describe('GET /api/admin/users/:id/person-candidates', () => {
  const BOTH: Permission[] = [
    PERMISSIONS.DIRECTORY_READ,
    PERMISSIONS.DIRECTORY_WRITE,
    PERMISSIONS.IDENTITY_READ,
    PERMISSIONS.IDENTITY_WRITE,
  ];

  it('suggests a person for an unlinked account, with the reason', async () => {
    await seedAdmin([...BOTH, PERMISSIONS.IDENTITY_SENSITIVE_READ]);
    const cookie = await authCookie('admin');
    await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      personalEmail: 'maya@gmail.test',
    });
    const user = await post('/api/admin/users', cookie, {
      login: 'm',
      email: 'maya@gmail.test',
      displayName: 'M',
      personId: null,
    });

    const res = await get(
      `/api/admin/users/${user.json().id}/person-candidates`,
      cookie,
    );

    expect(res.statusCode).toBe(200);
    expect(res.json().candidates[0]).toMatchObject({ rule: 'personalEmail' });
  });

  it('does not reveal a personal-email match without sensitive-read authority', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      personalEmail: 'maya@gmail.test',
    });
    const user = await post('/api/admin/users', cookie, {
      login: 'm',
      email: 'maya@gmail.test',
      displayName: 'Unrelated',
      personId: null,
    });

    const res = await get(`/api/admin/users/${user.json().id}/person-candidates`, cookie);

    expect(res.statusCode).toBe(200);
    expect(res.json().candidates).toEqual([]);
  });

  it('suggests nothing for an account that already has a person', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      personalEmail: 'maya@gmail.test',
    });
    const user = await post('/api/admin/users', cookie, {
      login: 'm',
      email: 'maya@gmail.test',
      displayName: 'M',
      personId: person.json().id,
    });

    const res = await get(
      `/api/admin/users/${user.json().id}/person-candidates`,
      cookie,
    );

    // An empty list rather than a 409: the caller is a screen deciding whether
    // to render a control, and a refusal it has to catch is a worse contract
    // than nothing to show.
    expect(res.statusCode).toBe(200);
    expect(res.json().candidates).toEqual([]);
  });

  it('offers a confident match that was not auto-linked', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      businessEmail: 'maya@acme.test',
    });
    await post('/api/admin/users', cookie, {
      login: 'first',
      email: 'first@acme.test',
      displayName: 'M',
      personId: person.json().id,
    });
    // Same work address, so confident by rule — but she already signs in.
    // Seeded directly: `first` carries maya@acme.test as her login, so the
    // create route now refuses a second unlinked account on it. An install
    // can still hold one from before.
    const second = await withTenant(ctx.tenantId, (tx) =>
      tx.user.create({
        data: { tenantId: ctx.tenantId, login: 'second', email: 'maya@acme.test', displayName: 'M' },
      }),
    );

    const res = await get(
      `/api/admin/users/${second.id}/person-candidates`,
      cookie,
    );

    expect(res.json().candidates[0]).toMatchObject({
      rule: 'businessEmail',
      hasActiveAccount: true,
    });
  });

  it('404s for an account that is not there', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');

    const res = await get(
      `/api/admin/users/${crypto.randomUUID()}/person-candidates`,
      cookie,
    );

    expect(res.statusCode).toBe(404);
  });

  it('refuses a caller who may not read people', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');

    const res = await get(
      `/api/admin/users/${crypto.randomUUID()}/person-candidates`,
      cookie,
    );

    expect(res.statusCode).toBe(403);
  });
});

/**
 * The backlog of accounts with nobody behind them, which the console created
 * itself: the Accounts form had no person field, so every account made there
 * orphaned itself and the only fix was one person's screen at a time.
 */
describe('GET /api/admin/users/unlinked', () => {
  const BOTH: Permission[] = [
    PERMISSIONS.DIRECTORY_READ,
    PERMISSIONS.DIRECTORY_WRITE,
    PERMISSIONS.IDENTITY_READ,
    PERMISSIONS.IDENTITY_WRITE,
  ];

  it('lists unlinked accounts with their best candidate', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
      businessEmail: 'maya@acme.test',
    });
    await post('/api/admin/users', cookie, {
      login: 'm',
      email: 'maya@acme.test',
      displayName: 'M',
      personId: null,
    });
    await post('/api/admin/users', cookie, {
      login: 'svc-backup',
      email: 'svc@acme.test',
      displayName: 'Backup',
      personId: null,
    });

    const res = await get('/api/admin/users/unlinked', cookie);

    const accounts = res.json().accounts as {
      login: string;
      topCandidate: unknown;
    }[];
    // The seeded admin is unlinked too, so filter to what this test made.
    expect(accounts.find((a) => a.login === 'm')!.topCandidate).toMatchObject({
      rule: 'businessEmail',
    });
    // A service account with nothing matching is LISTED with no suggestion
    // rather than hidden: the point of the screen is the whole backlog, and a
    // count that cannot be reconciled against the accounts table is worse
    // than a row somebody reads once.
    expect(
      accounts.find((a) => a.login === 'svc-backup')!.topCandidate,
    ).toBeNull();
  });

  it('does not list a service account, which belongs to no person by design', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    await post('/api/admin/users', cookie, {
      login: 'svc-sync',
      email: 'sync@acme.test',
      displayName: 'Sync',
      personId: null,
      kind: 'service',
    });

    const res = await get('/api/admin/users/unlinked', cookie);

    const logins = (res.json().accounts as { login: string }[]).map((a) => a.login);
    expect(logins).not.toContain('svc-sync');
  });

  it('does not list an account that already has a person', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');
    const person = await post('/api/admin/persons', cookie, {
      givenName: 'Maya',
      familyName: 'Okafor',
    });
    await post('/api/admin/users', cookie, {
      login: 'linked',
      email: 'l@acme.test',
      displayName: 'L',
      personId: person.json().id,
    });

    const res = await get('/api/admin/users/unlinked', cookie);

    const logins = (res.json().accounts as { login: string }[]).map((a) => a.login);
    expect(logins).not.toContain('linked');
  });

  it('is not read as an account id', async () => {
    await seedAdmin(BOTH);
    const cookie = await authCookie('admin');

    const res = await get('/api/admin/users/unlinked', cookie);

    // `/users/:id` would parse `unlinked` as a uuid and 400 on it.
    expect(res.statusCode).toBe(200);
  });
});

/**
 * Service accounts: an account an integration uses through API tokens.
 *
 * The live failure this covers: an administrator set a password on
 * `svc-claude`, the set flagged it must-change, and every request its token
 * made was refused from then on because nobody ever signs in as an
 * integration to change it.
 */
describe('service accounts', () => {
  const patch = (url: string, cookie: string, payload: unknown) =>
    ctx.app.inject({
      method: 'PATCH',
      url,
      headers: { host: ctx.host, cookie },
      payload: payload as object,
    });

  /** A token for `userId`, and a role letting it read the directory. */
  async function tokenFor(userId: string) {
    return withTenant(ctx.tenantId, async (tx) => {
      const role = await createRole(tx, `Reader ${userId}`, [PERMISSIONS.DIRECTORY_READ]);
      await assignRole(tx, userId, role.id);
      const issued = await issueApiToken(tx, {
        userId,
        name: 'integration',
        scopes: [],
        expiresAt: null,
        createdBy: null,
      });
      return issued.token;
    });
  }

  const withToken = (token: string) =>
    ctx.app.inject({
      method: 'GET',
      url: '/api/admin/users',
      headers: { host: ctx.host, authorization: `Bearer ${token}` },
    });

  it("keeps a service account's token working after an admin sets its password", async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const created = await post('/api/admin/users', cookie, {
      login: 'svc-claude',
      email: 'svc-claude@acme.test',
      displayName: 'Claude integration',
      personId: null,
      kind: 'service',
    });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ kind: 'service' });
    const id = created.json().id as string;
    const token = await tokenFor(id);

    const set = await post(`/api/admin/users/${id}/password`, cookie, {
      password: 'a-long-enough-password',
    });
    expect(set.statusCode).toBe(200);
    expect(set.json()).toMatchObject({ mustChange: false });

    expect((await withToken(token)).statusCode).toBe(200);
  });

  it("still refuses a PERSON account's token once an admin sets its password", async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const created = await post('/api/admin/users', cookie, {
      login: 'jdoe',
      email: 'jdoe@acme.test',
      displayName: 'J Doe',
    });
    const id = created.json().id as string;
    expect(created.json()).toMatchObject({ kind: 'person' });
    const token = await tokenFor(id);
    expect((await withToken(token)).statusCode).toBe(200);

    const set = await post(`/api/admin/users/${id}/password`, cookie, {
      password: 'a-long-enough-password',
    });
    expect(set.json()).toMatchObject({ mustChange: true });

    expect((await withToken(token)).statusCode).toBe(401);
  });

  it('marks an account as a service account, and audits the change', async () => {
    await seedAdmin([PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const cookie = await authCookie('admin');
    const created = await post('/api/admin/users', cookie, {
      login: 'svc-x',
      email: 'svc-x@acme.test',
      displayName: 'X',
      personId: null,
    });
    const id = created.json().id as string;

    const res = await patch(`/api/admin/users/${id}`, cookie, { kind: 'service' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ kind: 'service' });

    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'user.kindChanged', targetId: id } }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toEqual({ from: 'person', to: 'service' });
  });

  it("refuses to make a person's account a service account", async () => {
    await seedAdmin([
      PERMISSIONS.DIRECTORY_READ,
      PERMISSIONS.DIRECTORY_WRITE,
      PERMISSIONS.IDENTITY_WRITE,
    ]);
    const cookie = await authCookie('admin');
    const person = await withTenant(ctx.tenantId, (tx) =>
      createPerson(tx, { givenName: 'Jo', familyName: 'Doe' }),
    );
    const created = await post('/api/admin/users', cookie, {
      login: 'jo',
      email: 'jo@acme.test',
      displayName: 'Jo',
      personId: person.id,
    });
    const id = created.json().id as string;

    const res = await patch(`/api/admin/users/${id}`, cookie, { kind: 'service' });
    expect(res.statusCode).toBe(409);

    // Nor created as one with a person, nor linked to one afterwards.
    const both = await post('/api/admin/users', cookie, {
      login: 'jo2',
      email: 'jo2@acme.test',
      displayName: 'Jo',
      personId: person.id,
      kind: 'service',
    });
    expect(both.statusCode).toBe(409);

    const svc = await post('/api/admin/users', cookie, {
      login: 'svc-y',
      email: 'svc-y@acme.test',
      displayName: 'Y',
      personId: null,
      kind: 'service',
    });
    const link = await post(`/api/admin/persons/${person.id}/link-user`, cookie, {
      userId: svc.json().id,
    });
    expect(link.statusCode).toBe(409);
  });

  it('refuses the change without directory.write', async () => {
    const admin = await seedAdmin([PERMISSIONS.DIRECTORY_READ]);
    const cookie = await authCookie('admin');
    const res = await patch(`/api/admin/users/${admin.id}`, cookie, { kind: 'service' });
    expect(res.statusCode).toBe(403);
  });
});
