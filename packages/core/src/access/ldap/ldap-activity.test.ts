import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../../directory/user-service.js';
import { identifyLdapBind, type LdapBindInput } from '../../auth/ldap-bind.js';
import { createApplication } from '../application-service.js';
import { assignApplication } from '../assignment-service.js';
import { createAppPassword, prepareAppPassword } from './app-password-service.js';
import { LDAP_RECENT_BINDS, listLdapBindBlocks, listRecentLdapBinds } from './ldap-activity.js';
import { LDAP_THROTTLE } from './ldap-throttle.js';

let tenantId: string;
let nasId: string;
let wikiId: string;
let janePw: string;

const bind = (over: Partial<LdapBindInput> = {}) =>
  identifyLdapBind(
    tenantId,
    { login: 'jane', password: janePw, applicationId: nasId, accountKind: 'person', sourceIp: '192.0.2.10', ...over },
    new Date(),
  );
const db = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant(tenantId, fn);

beforeEach(async () => {
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
  const janeId = await db(async (tx) => {
    nasId = (await createApplication(tx, { name: 'NAS', slug: 'nas', type: 'ldap' })).id;
    wikiId = (await createApplication(tx, { name: 'Wiki', slug: 'wiki', type: 'ldap' })).id;
    const jane = await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane Doe' });
    await assignApplication(tx, nasId, { type: 'user', id: jane.id });
    return jane.id;
  });
  const { password, publicId, hash } = await prepareAppPassword();
  await db((tx) => createAppPassword(tx, { userId: janeId, applicationId: nasId, name: 'x', publicId, hash, expiresAt: null, createdBy: null }));
  janePw = password;
});

describe('listRecentLdapBinds', () => {
  it("lists the application's binds newest first, with login, address and reason", async () => {
    await bind({ login: 'nobody', password: 'wrong', sourceIp: '192.0.2.20' });
    await bind();
    await bind({ applicationId: wikiId });

    const binds = await db((tx) => listRecentLdapBinds(tx, nasId));
    expect(binds).toHaveLength(2);
    expect(binds[0]).toMatchObject({
      login: 'jane',
      accountKind: 'person',
      sourceIp: '192.0.2.10',
      outcome: 'success',
      reason: null,
      credential: 'app_password',
    });
    expect(binds[1]).toMatchObject({
      login: 'nobody',
      sourceIp: '192.0.2.20',
      outcome: 'failure',
      reason: 'invalid_credentials',
      credential: null,
    });
    expect(await db((tx) => listRecentLdapBinds(tx, wikiId))).toHaveLength(1);
  });

  it(`returns at most ${LDAP_RECENT_BINDS}`, async () => {
    for (let i = 0; i < LDAP_RECENT_BINDS + 2; i += 1) await bind();
    expect(await db((tx) => listRecentLdapBinds(tx, nasId))).toHaveLength(LDAP_RECENT_BINDS);
  });
});

describe('listLdapBindBlocks', () => {
  const tripLogin = async () => {
    for (let i = 0; i < LDAP_THROTTLE.loginThreshold; i += 1) await bind({ password: 'wrong' });
  };

  it('is empty when nothing is blocked', async () => {
    await bind({ password: 'wrong' });
    expect(await db((tx) => listLdapBindBlocks(tx, nasId, new Date()))).toEqual([]);
  });

  it('names a blocked login on its own application only', async () => {
    await tripLogin();
    const blocks = await db((tx) => listLdapBindBlocks(tx, nasId, new Date()));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ scope: 'login', login: 'jane', address: null });
    expect(blocks[0]!.blockedUntil.getTime()).toBeGreaterThan(Date.now());
    expect(await db((tx) => listLdapBindBlocks(tx, wikiId, new Date()))).toEqual([]);
  });

  it('leaves out a block that has lifted', async () => {
    await tripLogin();
    const later = new Date(Date.now() + LDAP_THROTTLE.firstBlockMs + 1000);
    expect(await db((tx) => listLdapBindBlocks(tx, nasId, later))).toEqual([]);
  });

  it('names a blocked address on every LDAP application of the tenant', async () => {
    for (let i = 0; i < LDAP_THROTTLE.addressThreshold; i += 1) {
      await bind({ login: `guess${i}`, password: 'wrong', sourceIp: '192.0.2.77' });
    }
    for (const applicationId of [nasId, wikiId]) {
      const blocks = await db((tx) => listLdapBindBlocks(tx, applicationId, new Date()));
      expect(blocks).toEqual([{ scope: 'address', login: null, address: '192.0.2.77', blockedUntil: expect.any(Date) }]);
    }
  });
});
