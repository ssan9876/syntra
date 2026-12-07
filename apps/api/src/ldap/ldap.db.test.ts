import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client, InsufficientAccessError, InvalidCredentialsError, NoSuchObjectError } from 'ldapts';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase, verifyTestEmailDomains } from '@syntra/db/src/test-support.js';
import {
  addMember,
  assignApplication,
  createAppPassword,
  createApplication,
  createGroup,
  createUser,
  hashPassword,
  listLdapApplicationRoutes,
  prepareAppPassword,
  revokeAppPassword,
  setLdapPrimaryPasswordAllowed,
  setPasswordHash,
  upsertLdapConfig,
  DEFAULT_LDAP_ATTRIBUTE_MAPPING,
} from '@syntra/core';
import { LdapServer } from '@syntra/protocols/ldap';
import { testTlsMaterial } from '@syntra/protocols/ldap/test-tls';
import { LdapAppRouter } from './app-router.js';
import { createLdapBackend, type LdapIdentity } from './backend.js';
import { defaultLdapBackendDeps } from './wiring.js';

/**
 * The LDAP listener end to end: ldapts against the real listener, the real
 * `authorize()`, and the database. Needs DATABASE_URL like every DB suite.
 */

let server: LdapServer<LdapIdentity>;
let port: number;
const logs: string[] = [];

interface World {
  acme: { tenantId: string; appId: string; jane: string; john: string; mallory: string; svc: string; janePw: string; svcPw: string };
  globex: { tenantId: string; appId: string; bob: string; bobPw: string };
}
let world: World;

beforeAll(async () => {
  server = new LdapServer({
    backend: createLdapBackend({
      ...defaultLdapBackendDeps({ rateLimit: null, limits: { perAddress: 1000, perTenant: 1000 }, log: (_l, _f, m) => logs.push(m) }),
      // Routes are read on every bind: each test resets the database, and a
      // route kept from the test before names a tenant that is gone.
      router: new LdapAppRouter(listLdapApplicationRoutes, -1),
      snapshotTtlMs: 0,
    }),
    tls: await testTlsMaterial(),
  });
  port = await server.listenTls(0, '127.0.0.1');
});
afterAll(() => server.close());

async function tenantWithLdapApp(slug: string) {
  const tenant = await prisma.tenant.create({ data: { name: slug, slug } });
  await verifyTestEmailDomains(tenant.id);
  const app = await withTenant(tenant.id, async (tx) => {
    const created = await createApplication(tx, { name: `${slug} LDAP`, slug: 'ldap', type: 'ldap' });
    await upsertLdapConfig(tx, created.id, {
      baseDn: `dc=${slug},dc=syntra`,
      baseDnNormalized: `dc=${slug},dc=syntra`,
      attributeMapping: DEFAULT_LDAP_ATTRIBUTE_MAPPING,
    });
    return created;
  });
  return { tenantId: tenant.id, appId: app.id };
}

async function appPassword(tenantId: string, userId: string, applicationId: string, expiresAt: Date | null = null) {
  const { password, publicId, hash } = await prepareAppPassword();
  const row = await withTenant(tenantId, (tx) =>
    createAppPassword(tx, { userId, applicationId, name: 'test', publicId, hash, expiresAt, createdBy: userId }),
  );
  return { password, id: row.id };
}

beforeEach(async () => {
  await resetDatabase();
  const acme = await tenantWithLdapApp('acme');
  const globex = await tenantWithLdapApp('globex');

  const a = await withTenant(acme.tenantId, async (tx) => {
    const jane = await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane Doe' });
    const john = await createUser(tx, { login: 'john', email: 'john@acme.test', displayName: 'John Smith' });
    const mallory = await createUser(tx, { login: 'mallory', email: 'mallory@acme.test', displayName: 'Mallory' });
    const svc = await createUser(tx, { login: 'svc-jenkins', email: 'svc@acme.test', displayName: 'Jenkins', kind: 'service' });
    const admins = await createGroup(tx, 'Admins');
    await addMember(tx, admins.id, jane.id);
    await addMember(tx, admins.id, mallory.id);
    await assignApplication(tx, acme.appId, { type: 'user', id: jane.id });
    await assignApplication(tx, acme.appId, { type: 'user', id: john.id });
    return { jane: jane.id, john: john.id, mallory: mallory.id, svc: svc.id };
  });
  const janeHash = await hashPassword('jane-primary-password');
  await withTenant(acme.tenantId, (tx) => setPasswordHash(tx, a.jane, janeHash));

  const g = await withTenant(globex.tenantId, async (tx) => {
    const bob = await createUser(tx, { login: 'bob', email: 'bob@example.test', displayName: 'Bob' });
    await assignApplication(tx, globex.appId, { type: 'user', id: bob.id });
    return { bob: bob.id };
  });

  world = {
    acme: {
      ...acme,
      ...a,
      janePw: (await appPassword(acme.tenantId, a.jane, acme.appId)).password,
      svcPw: (await appPassword(acme.tenantId, a.svc, acme.appId)).password,
    },
    globex: { ...globex, ...g, bobPw: (await appPassword(globex.tenantId, g.bob, globex.appId)).password },
  };
});

const client = () => new Client({ url: `ldaps://127.0.0.1:${port}`, tlsOptions: { rejectUnauthorized: false }, timeout: 10_000 });
const JANE = 'uid=jane,ou=people,dc=acme,dc=syntra';

async function bindFails(dn: string, password: string) {
  const c = client();
  try {
    await expect(c.bind(dn, password)).rejects.toBeInstanceOf(InvalidCredentialsError);
  } finally {
    await c.unbind();
  }
}

const ldapBindEvents = (tenantId: string) =>
  withTenant(tenantId, (tx) => tx.auditEvent.findMany({ where: { action: 'ldap.bind' }, orderBy: { sequence: 'asc' } }));

describe('bind', () => {
  it('accepts an app password and audits it', async () => {
    const c = client();
    await c.bind(JANE, world.acme.janePw);
    await c.unbind();
    const events = await ldapBindEvents(world.acme.tenantId);
    expect(events.at(-1)).toMatchObject({ outcome: 'success', actorUserId: world.acme.jane, targetId: world.acme.appId });
    const row = await withTenant(world.acme.tenantId, (tx) => tx.appPassword.findFirstOrThrow({ where: { userId: world.acme.jane } }));
    expect(row.lastUsedAt).not.toBeNull();
  });

  it('refuses uid=j_ne and uid=j% with jane\'s app password', async () => {
    for (const uid of ['j_ne', 'j%']) {
      await bindFails(`uid=${uid},ou=people,dc=acme,dc=syntra`, world.acme.janePw);
    }
    const events = await ldapBindEvents(world.acme.tenantId);
    expect(events.map((e) => [e.outcome, e.actorUserId])).toEqual([['failure', null], ['failure', null]]);
  });

  it('names nobody in the log line for a login that only a wildcard would match', async () => {
    const { lookupUser } = defaultLdapBackendDeps({ rateLimit: null, limits: { perAddress: 1, perTenant: 1 }, log: () => undefined });
    expect(await lookupUser(world.acme.tenantId, 'j_ne', 'person')).toBeNull();
    expect(await lookupUser(world.acme.tenantId, 'JANE', 'person')).toMatchObject({ id: world.acme.jane });
  });

  it('throttles repeated failures on LDAP only, leaving portal sign-in alone', async () => {
    await withTenant(world.acme.tenantId, (tx) =>
      tx.tenant.update({ where: { id: world.acme.tenantId }, data: { lockoutThreshold: 2, lockoutWindowMinutes: 15, lockoutDurationMinutes: 15 } }),
    );
    for (let i = 0; i < 5; i += 1) await bindFails(JANE, `wrong-${i}`);
    // Throttled now: a password that is not an app password gets busy.
    for (let i = 0; i < 3; i += 1) {
      const c = client();
      await expect(c.bind(JANE, 'jane-primary-password')).rejects.toMatchObject({ code: 51 });
      await c.unbind();
    }
    // The app password still binds.
    const c = client();
    await c.bind(JANE, world.acme.janePw);
    await c.unbind();
    const events = await ldapBindEvents(world.acme.tenantId);
    const failures = events.filter((e) => e.outcome === 'failure');
    expect(failures.map((e) => (e.payload as { reason?: string }).reason)).toEqual(Array(5).fill('invalid_credentials'));
    const trips = await withTenant(world.acme.tenantId, (tx) => tx.auditEvent.count({ where: { action: 'ldap.bind_throttled' } }));
    expect(trips).toBe(1);
    // The account lockout (threshold 2) counted none of it.
    expect(await withTenant(world.acme.tenantId, (tx) => tx.loginLockout.count())).toBe(0);
    expect(logs).toContain('ldap bind failed: too many failed binds for this login or address');
  });

  it('refuses a person not assigned to the application', async () => {
    const { password } = await withTenant(world.acme.tenantId, async (tx) => {
      // An app password made directly, as if assignment had been removed after.
      const prepared = await prepareAppPassword();
      await tx.appPassword.create({
        data: { tenantId: world.acme.tenantId, userId: world.acme.mallory, applicationId: world.acme.appId, name: 'x', publicId: prepared.publicId, hash: prepared.hash },
      });
      return prepared;
    });
    await bindFails('uid=mallory,ou=people,dc=acme,dc=syntra', password);
    const events = await ldapBindEvents(world.acme.tenantId);
    expect((events.at(-1)!.payload as { reason: string }).reason).toBe('not_assigned');
  });

  it('refuses a revoked app password', async () => {
    const { password, id } = await appPassword(world.acme.tenantId, world.acme.john, world.acme.appId);
    await withTenant(world.acme.tenantId, (tx) => revokeAppPassword(tx, { id, userId: world.acme.john, actorUserId: world.acme.john }));
    await bindFails('uid=john,ou=people,dc=acme,dc=syntra', password);
  });

  it('refuses an expired app password as it refuses an unknown one, and audits that it expired', async () => {
    const { password } = await appPassword(world.acme.tenantId, world.acme.john, world.acme.appId, new Date(Date.now() + 1000));
    await new Promise((r) => setTimeout(r, 1200));
    const answer = async (value: string) => {
      const c = client();
      const error = (await c.bind('uid=john,ou=people,dc=acme,dc=syntra', value).then(
        () => null,
        (cause: unknown) => cause,
      )) as InvalidCredentialsError | null;
      await c.unbind();
      return error;
    };
    const expired = await answer(password);
    const unknown = await answer(password.replace(/^sap_[a-z0-9]{8}/, 'sap_zzzzzzzz'));
    expect(expired).toBeInstanceOf(InvalidCredentialsError);
    expect(unknown).toBeInstanceOf(InvalidCredentialsError);
    // The same code and the same words: the client cannot tell them apart.
    expect({ code: expired!.code, message: expired!.message }).toEqual({ code: unknown!.code, message: unknown!.message });

    const events = await ldapBindEvents(world.acme.tenantId);
    expect(events.slice(-2).map((e) => (e.payload as { reason?: string }).reason)).toEqual(['app_password_expired', 'invalid_credentials']);
    expect(events.at(-2)).toMatchObject({ outcome: 'failure', actorUserId: world.acme.john, targetId: world.acme.appId });
    expect(logs).toContain('ldap bind failed: app password expired');
  });

  it('refuses the primary password by default, and accepts it once the policy allows', async () => {
    await bindFails(JANE, 'jane-primary-password');
    await withTenant(world.acme.tenantId, (tx) => setLdapPrimaryPasswordAllowed(tx, world.acme.appId, true));
    const c = client();
    await c.bind(JANE, 'jane-primary-password');
    await c.unbind();
  });

  it('refuses a deactivated person', async () => {
    await withTenant(world.acme.tenantId, (tx) => tx.user.update({ where: { id: world.acme.jane }, data: { status: 'inactive' } }));
    await bindFails(JANE, world.acme.janePw);
  });

  it('refuses when the sign-in policy denies the LDAP application', async () => {
    await withTenant(world.acme.tenantId, async (tx) => {
      const policy = await tx.authPolicy.upsert({
        where: { tenantId: world.acme.tenantId },
        create: { tenantId: world.acme.tenantId },
        update: {},
      });
      await tx.authPolicyRule.create({
        data: { tenantId: world.acme.tenantId, policyId: policy.id, position: 0, name: 'No LDAP', outcome: 'deny', applicationIds: [world.acme.appId] },
      });
    });
    await bindFails(JANE, world.acme.janePw);
  });

  it('a person DN cannot bind a service account, nor the reverse', async () => {
    await bindFails('uid=svc-jenkins,ou=people,dc=acme,dc=syntra', world.acme.svcPw);
    await bindFails('uid=jane,ou=services,dc=acme,dc=syntra', world.acme.janePw);
  });
});

describe('search', () => {
  it('shows only assigned people, as inetOrgPerson with memberOf', async () => {
    const c = client();
    await c.bind(JANE, world.acme.janePw);
    const { searchEntries } = await c.search('ou=people,dc=acme,dc=syntra', { filter: '(objectClass=inetOrgPerson)', attributes: ['*', '+'] });
    expect(searchEntries.map((e) => e.uid).sort()).toEqual(['jane', 'john']);
    const jane = searchEntries.find((e) => e.uid === 'jane')!;
    expect(jane).toMatchObject({ cn: 'Jane Doe', mail: 'jane@acme.test', memberOf: 'cn=Admins,ou=groups,dc=acme,dc=syntra', entryUUID: world.acme.jane });
    await c.unbind();
  });

  it('shows groups with visible members only', async () => {
    const c = client();
    await c.bind(JANE, world.acme.janePw);
    const { searchEntries } = await c.search('ou=groups,dc=acme,dc=syntra', { scope: 'one', filter: '(objectClass=groupOfNames)' });
    expect(searchEntries).toEqual([
      expect.objectContaining({ cn: 'Admins', member: 'uid=jane,ou=people,dc=acme,dc=syntra' }),
    ]);
    await c.unbind();
  });

  it('a service account binds from ou=services and searches the subtree', async () => {
    const c = client();
    await c.bind('uid=svc-jenkins,ou=services,dc=acme,dc=syntra', world.acme.svcPw);
    const { searchEntries } = await c.search('dc=acme,dc=syntra', { filter: '(uid=jane)' });
    expect(searchEntries.map((e) => e.dn)).toEqual([JANE]);
    await c.unbind();
  });

  it('tenant A cannot see tenant B', async () => {
    await bindFails('uid=bob,ou=people,dc=acme,dc=syntra', world.globex.bobPw);
    await bindFails('uid=jane,ou=people,dc=globex,dc=syntra', world.acme.janePw);
    const c = client();
    await c.bind(JANE, world.acme.janePw);
    await expect(c.search('dc=globex,dc=syntra', {})).rejects.toBeInstanceOf(NoSuchObjectError);
    const { searchEntries } = await c.search('dc=acme,dc=syntra', { filter: '(uid=bob)' });
    expect(searchEntries).toEqual([]);
    await c.unbind();
  });

  it('a revoked app password ends its open connection at the next search', async () => {
    const { password, id } = await appPassword(world.acme.tenantId, world.acme.john, world.acme.appId);
    const c = client();
    await c.bind('uid=john,ou=people,dc=acme,dc=syntra', password);
    await c.search('dc=acme,dc=syntra', { scope: 'base' });
    await withTenant(world.acme.tenantId, (tx) => revokeAppPassword(tx, { id, userId: world.acme.john, actorUserId: world.acme.john }));
    await expect(c.search('dc=acme,dc=syntra', { scope: 'base' })).rejects.toBeInstanceOf(InsufficientAccessError);
    await c.unbind().catch(() => undefined);
  });

  it('an expired app password ends its open connection at the next search', async () => {
    const { password } = await appPassword(world.acme.tenantId, world.acme.john, world.acme.appId, new Date(Date.now() + 1500));
    const c = client();
    await c.bind('uid=john,ou=people,dc=acme,dc=syntra', password);
    await new Promise((r) => setTimeout(r, 1700));
    await expect(c.search('dc=acme,dc=syntra', { scope: 'base' })).rejects.toBeInstanceOf(InsufficientAccessError);
    await c.unbind().catch(() => undefined);
  });

  it('a deactivated login ends its open connection at the next search', async () => {
    const c = client();
    await c.bind(JANE, world.acme.janePw);
    await withTenant(world.acme.tenantId, (tx) => tx.user.update({ where: { id: world.acme.jane }, data: { status: 'inactive' } }));
    await expect(c.search('dc=acme,dc=syntra', { scope: 'base' })).rejects.toBeInstanceOf(InsufficientAccessError);
    await c.unbind().catch(() => undefined);
  });

  it('an unassigned bound person stops seeing the directory', async () => {
    const c = client();
    await c.bind('uid=john,ou=people,dc=acme,dc=syntra', (await appPassword(world.acme.tenantId, world.acme.john, world.acme.appId)).password);
    await withTenant(world.acme.tenantId, (tx) => tx.appAssignment.deleteMany({ where: { userId: world.acme.john } }));
    await expect(c.search('dc=acme,dc=syntra', { scope: 'base' })).rejects.toBeInstanceOf(InsufficientAccessError);
    await c.unbind();
  });
});
