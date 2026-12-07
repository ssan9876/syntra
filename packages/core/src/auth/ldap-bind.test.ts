import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../directory/user-service.js';
import { createApplication } from '../access/application-service.js';
import { assignApplication } from '../access/assignment-service.js';
import { createAppPassword, prepareAppPassword } from '../access/ldap/app-password-service.js';
import { setLdapPrimaryPasswordAllowed } from '../access/ldap/ldap-config-service.js';
import { LDAP_THROTTLE } from '../access/ldap/ldap-throttle.js';
import { authenticate } from './login-service.js';
import { hashPassword, setPasswordHash } from './password.js';
import { identifyLdapBind, type LdapBindInput } from './ldap-bind.js';

/** Counts Argon2 verifications. */
const probe = vi.hoisted(() => ({ verifications: 0 }));
vi.mock('./password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./password.js')>();
  return {
    ...actual,
    verifyPassword: async (hash: string, plain: string) => {
      probe.verifications += 1;
      return actual.verifyPassword(hash, plain);
    },
  };
});

let tenantId: string;
let appId: string;
let janeId: string;
let janePw: string;

async function makeAppPassword(userId: string) {
  const { password, publicId, hash } = await prepareAppPassword();
  await withTenant(tenantId, (tx) =>
    createAppPassword(tx, { userId, applicationId: appId, name: 'x', publicId, hash, expiresAt: null, createdBy: null }),
  );
  return password;
}

const bind = (over: Partial<LdapBindInput> = {}) =>
  identifyLdapBind(
    tenantId,
    { login: 'jane', password: janePw, applicationId: appId, accountKind: 'person', sourceIp: '192.0.2.10', ...over },
    new Date(),
  );

/** Verifications one bind costs. */
async function cost(over: Partial<LdapBindInput>): Promise<number> {
  const before = probe.verifications;
  await bind(over);
  return probe.verifications - before;
}

beforeEach(async () => {
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme', lockoutThreshold: 3 } })).id;
  await withTenant(tenantId, async (tx) => {
    appId = (await createApplication(tx, { name: 'NAS', slug: 'nas', type: 'ldap' })).id;
    janeId = (await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane Doe' })).id;
    await assignApplication(tx, appId, { type: 'user', id: janeId });
  });
  const hash = await hashPassword('jane-primary');
  await withTenant(tenantId, (tx) => setPasswordHash(tx, janeId, hash));
  janePw = await makeAppPassword(janeId);
});

describe('identifyLdapBind: constant cost', () => {
  it('verifies exactly one hash on every path, whatever the login holds', async () => {
    // Four more app passwords: the cost must not follow the count.
    for (let i = 0; i < 4; i += 1) await makeAppPassword(janeId);
    const unknownId = janePw.replace(/^sap_[a-z0-9]{8}/, 'sap_zzzzzzzz');
    expect(await cost({})).toBe(1); // the right app password
    expect(await cost({ password: unknownId })).toBe(1); // unknown public id
    expect(await cost({ login: 'nobody' })).toBe(1); // unknown login
    expect(await cost({ password: 'not-shaped' })).toBe(1); // malformed, primary not allowed
    await withTenant(tenantId, (tx) => setLdapPrimaryPasswordAllowed(tx, appId, true));
    expect(await cost({ password: 'jane-primary' })).toBe(1); // primary allowed
    expect(await cost({ password: 'wrong-primary' })).toBe(1);
  });

  it('accepts the app password it names, and returns its id', async () => {
    const result = await bind();
    expect(result).toMatchObject({ ok: true, userId: janeId, credential: 'app_password' });
    expect(result.ok && result.appPasswordId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("refuses another login's app password, even with the right public id", async () => {
    const john = await withTenant(tenantId, (tx) => createUser(tx, { login: 'john', email: 'john@acme.test', displayName: 'John' }));
    await withTenant(tenantId, (tx) => assignApplication(tx, appId, { type: 'user', id: john.id }));
    expect(await bind({ login: 'john' })).toMatchObject({ ok: false, reason: 'invalid_credentials' });
  });
});

describe('identifyLdapBind: the login is a name, not a pattern', () => {
  it('binds jane as JANE, and refuses j_ne and j% with her app password', async () => {
    expect(await bind({ login: 'JANE' })).toMatchObject({ ok: true, userId: janeId });
    for (const login of ['j_ne', 'j%', '%']) {
      expect(await bind({ login }), login).toEqual({ ok: false, userId: null, reason: 'invalid_credentials' });
    }
  });
});

describe('identifyLdapBind: an expired app password', () => {
  /** Moves the expiry of the app password `value` names into the past. */
  const expire = (value: string) =>
    withTenant(tenantId, (tx) =>
      tx.appPassword.updateMany({ where: { publicId: value.slice(4, 12) }, data: { expiresAt: new Date(Date.now() - 1000) } }),
    );
  const lastBind = () =>
    withTenant(tenantId, (tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'ldap.bind' }, orderBy: { sequence: 'desc' } }));

  it('refuses the right value, audits that it expired, and costs one verification', async () => {
    await expire(janePw);
    const before = probe.verifications;
    expect(await bind()).toEqual({ ok: false, userId: janeId, reason: 'app_password_expired' });
    expect(probe.verifications - before).toBe(1);
    expect(await lastBind()).toMatchObject({
      outcome: 'failure',
      targetId: appId,
      payload: expect.objectContaining({ login: 'jane', reason: 'app_password_expired' }),
    });
    // Not marked used, and counted by the throttle like any failed bind.
    const row = await withTenant(tenantId, (tx) => tx.appPassword.findFirstOrThrow({ where: { publicId: janePw.slice(4, 12) } }));
    expect(row.lastUsedAt).toBeNull();
    expect(await withTenant(tenantId, (tx) => tx.ldapBindThrottle.count({ where: { failures: 1 } }))).toBe(2);
  });

  it('refuses a wrong value for it as invalid credentials', async () => {
    await expire(janePw);
    const wrong = `${janePw.slice(0, -1)}${janePw.endsWith('a') ? 'b' : 'a'}`;
    expect(await bind({ password: wrong })).toMatchObject({ ok: false, reason: 'invalid_credentials' });
    expect((await lastBind()).payload).toMatchObject({ reason: 'invalid_credentials' });
  });

  it('binds until the expiry, and another app password of the login still binds after it', async () => {
    const other = await makeAppPassword(janeId);
    await withTenant(tenantId, (tx) =>
      tx.appPassword.updateMany({ where: { publicId: janePw.slice(4, 12) }, data: { expiresAt: new Date(Date.now() + 60_000) } }),
    );
    expect(await bind()).toMatchObject({ ok: true, credential: 'app_password' });
    await expire(janePw);
    expect(await bind()).toMatchObject({ ok: false, reason: 'app_password_expired' });
    expect(await bind({ password: other })).toMatchObject({ ok: true, credential: 'app_password' });
  });
});

describe('identifyLdapBind: while second-factor verification is locked', () => {
  const lockFactors = () =>
    withTenant(tenantId, (tx) =>
      tx.factorLockout.create({
        data: { tenantId, userId: janeId, failedCount: 10, lastFailedAt: new Date(), lockedUntil: new Date(Date.now() + 15 * 60_000) },
      }),
    );

  it('refuses the primary password, and audits why', async () => {
    await withTenant(tenantId, (tx) => setLdapPrimaryPasswordAllowed(tx, appId, true));
    expect(await bind({ password: 'jane-primary' })).toMatchObject({ ok: true, credential: 'primary_password' });
    await lockFactors();
    expect(await bind({ password: 'jane-primary' })).toEqual({ ok: false, userId: janeId, reason: 'factor_locked' });
    const last = await withTenant(tenantId, (tx) =>
      tx.auditEvent.findFirstOrThrow({ where: { action: 'ldap.bind' }, orderBy: { sequence: 'desc' } }),
    );
    expect(last).toMatchObject({ outcome: 'failure', payload: expect.objectContaining({ reason: 'factor_locked' }) });
  });

  it('still accepts an app password', async () => {
    await lockFactors();
    expect(await bind()).toMatchObject({ ok: true, credential: 'app_password' });
  });
});

describe('identifyLdapBind: throttle', () => {
  it('blocks a login on one application after repeated failures, without touching the account lockout', async () => {
    for (let i = 0; i < LDAP_THROTTLE.loginThreshold; i += 1) {
      expect(await bind({ password: 'wrong' })).toMatchObject({ ok: false, reason: 'invalid_credentials' });
    }
    // Blocked now: a password that is not an app password is refused without
    // a verification, the right primary password included.
    await withTenant(tenantId, (tx) => setLdapPrimaryPasswordAllowed(tx, appId, true));
    const before = probe.verifications;
    expect(await bind({ password: 'jane-primary' })).toMatchObject({ ok: false, reason: 'throttled' });
    expect(await bind({ password: 'wrong' })).toMatchObject({ ok: false, reason: 'throttled' });
    expect(probe.verifications).toBe(before);

    // An app password still binds, so nobody can stop it with wrong guesses.
    expect(await bind()).toMatchObject({ ok: true });
    // A wrong one is refused, and during the block is neither counted nor audited.
    const failuresBefore = await withTenant(tenantId, (tx) => tx.auditEvent.count({ where: { action: 'ldap.bind', outcome: 'failure' } }));
    expect(await bind({ password: `${janePw.slice(0, -1)}${janePw.endsWith('a') ? 'b' : 'a'}` })).toMatchObject({ ok: false, reason: 'invalid_credentials' });
    expect(await withTenant(tenantId, (tx) => tx.auditEvent.count({ where: { action: 'ldap.bind', outcome: 'failure' } }))).toBe(failuresBefore);

    // The lockout (threshold 3) never saw any of it: portal sign-in works.
    expect(await withTenant(tenantId, (tx) => tx.loginLockout.count())).toBe(0);
    expect(await authenticate(tenantId, { login: 'jane', password: 'jane-primary', sourceIp: '192.0.2.10' })).toMatchObject({ ok: true });

    // Audited once per trip, not per refused attempt.
    const trips = await withTenant(tenantId, (tx) => tx.auditEvent.findMany({ where: { action: 'ldap.bind_throttled' } }));
    expect(trips).toHaveLength(1);
    expect(trips[0]!.payload).toMatchObject({ scope: 'login', login: 'jane', level: 1 });
  });

  it('blocks an address that fails across many logins', async () => {
    for (let i = 0; i < LDAP_THROTTLE.addressThreshold; i += 1) {
      await bind({ login: `guess${i}`, password: 'wrong' });
    }
    expect(await bind({ password: 'jane-primary' })).toMatchObject({ ok: false, reason: 'throttled' });
    // The application's own binds with app passwords go on from that address.
    expect(await bind()).toMatchObject({ ok: true });
    // Another address is not affected.
    expect(await bind({ sourceIp: '192.0.2.99' })).toMatchObject({ ok: true });
  });

  it('doubles the block on the next trip', async () => {
    for (let i = 0; i < LDAP_THROTTLE.loginThreshold; i += 1) await bind({ password: 'wrong' });
    // Lift the first block by hand, as time passing would.
    await withTenant(tenantId, (tx) => tx.ldapBindThrottle.updateMany({ data: { blockedUntil: new Date(Date.now() - 1000) } }));
    for (let i = 0; i < LDAP_THROTTLE.loginThreshold; i += 1) await bind({ password: 'wrong' });
    const rows = await withTenant(tenantId, (tx) => tx.ldapBindThrottle.findMany({ where: { level: 2 } }));
    expect(rows).toHaveLength(1);
    const seconds = (rows[0]!.blockedUntil!.getTime() - Date.now()) / 1000;
    expect(seconds).toBeGreaterThan(100);
    expect(seconds).toBeLessThanOrEqual(120);
  });

  it('a successful bind leaves a portal lockout count alone', async () => {
    await authenticate(tenantId, { login: 'jane', password: 'wrong', sourceIp: '192.0.2.10' });
    expect(await bind()).toMatchObject({ ok: true });
    const lockout = await withTenant(tenantId, (tx) => tx.loginLockout.findUnique({ where: { userId: janeId } }));
    expect(lockout?.failedCount).toBe(1);
  });
});
