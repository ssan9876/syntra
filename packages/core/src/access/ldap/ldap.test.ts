import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../../directory/user-service.js';
import { addMember, createGroup } from '../../directory/group-service.js';
import { createApplication } from '../application-service.js';
import { assignApplication } from '../assignment-service.js';
import { isApplicationAssigned } from '../resolve.js';
import {
  AppPasswordError,
  MAX_APP_PASSWORDS_PER_APP,
  createAppPassword,
  generateAppPassword,
  listAppPasswords,
  prepareAppPassword,
  revokeAppPassword,
} from './app-password-service.js';
import { LdapConfigError, defaultBaseDn, findLdapConfig, upsertLdapConfig, validateAttributeMapping } from './ldap-config-service.js';
import { assignedUserIdsForApplication, loadLdapDirectory } from './ldap-directory.js';

let tenantId: string;
let appId: string;
let userId: string;

beforeEach(async () => {
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
  await withTenant(tenantId, async (tx) => {
    appId = (await createApplication(tx, { name: 'NAS', slug: 'nas', type: 'ldap' })).id;
    userId = (await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane Doe' })).id;
  });
});

describe('app passwords', () => {
  it('generates 25 characters in groups of five from an unambiguous alphabet', () => {
    const pw = generateAppPassword();
    expect(pw).toMatch(/^[a-hjkmnp-z1-9]{5}(-[a-hjkmnp-z1-9]{5}){4}$/);
    expect(generateAppPassword()).not.toBe(pw);
  });

  it('stores a hash, never the password', async () => {
    const { password, hash } = await prepareAppPassword();
    await withTenant(tenantId, (tx) => createAppPassword(tx, { userId, applicationId: appId, name: 'NAS', hash, expiresAt: null, createdBy: userId }));
    const row = await withTenant(tenantId, (tx) => tx.appPassword.findFirstOrThrow());
    expect(JSON.stringify(row)).not.toContain(password);
    expect(row.hash.startsWith('$argon2id$')).toBe(true);
  });

  it('refuses a non-LDAP application, a past expiry and more than the cap', async () => {
    const { hash } = await prepareAppPassword();
    const bookmark = await withTenant(tenantId, (tx) => createApplication(tx, { name: 'Wiki', slug: 'wiki', launchUrl: 'https://wiki.acme.test' }));
    const make = (over: Partial<Parameters<typeof createAppPassword>[1]> = {}) =>
      withTenant(tenantId, (tx) => createAppPassword(tx, { userId, applicationId: appId, name: 'x', hash, expiresAt: null, createdBy: null, ...over }));
    await expect(make({ applicationId: bookmark.id })).rejects.toMatchObject({ code: 'not_ldap_application' });
    await expect(make({ expiresAt: new Date(Date.now() - 1000) })).rejects.toMatchObject({ code: 'invalid_expiry' });
    for (let i = 0; i < MAX_APP_PASSWORDS_PER_APP; i += 1) await make();
    await expect(make()).rejects.toBeInstanceOf(AppPasswordError);
  });

  it('revokes only the holder\'s own, and lists revoked ones', async () => {
    const { hash } = await prepareAppPassword();
    const row = await withTenant(tenantId, (tx) => createAppPassword(tx, { userId, applicationId: appId, name: 'NAS', hash, expiresAt: null, createdBy: null }));
    const other = await withTenant(tenantId, (tx) => createUser(tx, { login: 'john', email: 'john@acme.test', displayName: 'John' }));
    await expect(
      withTenant(tenantId, (tx) => revokeAppPassword(tx, { id: row.id, userId: other.id, actorUserId: other.id })),
    ).rejects.toMatchObject({ code: 'not_found' });
    await withTenant(tenantId, (tx) => revokeAppPassword(tx, { id: row.id, userId, actorUserId: userId }));
    const [listed] = await withTenant(tenantId, (tx) => listAppPasswords(tx, userId));
    expect(listed!.revokedAt).not.toBeNull();
    expect(listed!.applicationName).toBe('NAS');
  });
});

describe('LDAP settings', () => {
  it('defaults the base DN to the tenant, then under it', () => {
    expect(defaultBaseDn('acme', 'nas', () => false)).toBe('dc=acme,dc=syntra');
    expect(defaultBaseDn('acme', 'nas', () => true)).toBe('dc=nas,dc=acme,dc=syntra');
  });

  it('validates the attribute mapping', () => {
    expect(() => validateAttributeMapping({ uid: 'login' })).toThrow(LdapConfigError);
    expect(() => validateAttributeMapping({ mail: 'password' })).toThrow(LdapConfigError);
    expect(() => validateAttributeMapping({ 'bad name': 'email' })).toThrow(LdapConfigError);
    expect(() => validateAttributeMapping({ mail: 'email', MAIL: 'email' })).toThrow(LdapConfigError);
    expect(validateAttributeMapping({ employeeNumber: 'externalId' })).toEqual({ employeeNumber: 'externalId' });
  });

  it('refuses a base DN another tenant holds', async () => {
    await withTenant(tenantId, (tx) => upsertLdapConfig(tx, appId, { baseDn: 'dc=acme,dc=syntra', baseDnNormalized: 'dc=acme,dc=syntra', attributeMapping: {} }));
    const other = (await prisma.tenant.create({ data: { name: 'Globex', slug: 'globex' } })).id;
    const otherApp = await withTenant(other, (tx) => createApplication(tx, { name: 'NAS', slug: 'nas', type: 'ldap' }));
    await expect(
      withTenant(other, (tx) => upsertLdapConfig(tx, otherApp.id, { baseDn: 'DC=Acme,DC=Syntra', baseDnNormalized: 'dc=acme,dc=syntra', attributeMapping: {} })),
    ).rejects.toBeInstanceOf(LdapConfigError);
    expect(await withTenant(tenantId, (tx) => findLdapConfig(tx, appId))).toMatchObject({ baseDn: 'dc=acme,dc=syntra', primaryPasswordAllowed: false });
  });
});

describe('assignedUserIdsForApplication', () => {
  it('agrees with isApplicationAssigned across user, group and org unit assignments', async () => {
    const ids = await withTenant(tenantId, async (tx) => {
      const parent = await tx.orgUnit.create({ data: { tenantId, name: 'Head office' } });
      const child = await tx.orgUnit.create({ data: { tenantId, name: 'IT', parentId: parent.id } });
      const closed = await tx.orgUnit.create({ data: { tenantId, name: 'Closed', parentId: parent.id, status: 'inactive' } });
      const inUnit = await createUser(tx, { login: 'it', email: 'it@acme.test', displayName: 'IT', orgUnitId: child.id });
      const inClosed = await createUser(tx, { login: 'closed', email: 'closed@acme.test', displayName: 'Closed', orgUnitId: closed.id });
      const viaGroup = await createUser(tx, { login: 'grp', email: 'grp@acme.test', displayName: 'Group' });
      const viaDeadGroup = await createUser(tx, { login: 'dead', email: 'dead@acme.test', displayName: 'Dead' });
      const nobody = await createUser(tx, { login: 'nobody', email: 'nobody@acme.test', displayName: 'Nobody' });
      const group = await createGroup(tx, 'Staff');
      const dead = await createGroup(tx, 'Old');
      await addMember(tx, group.id, viaGroup.id);
      await addMember(tx, dead.id, viaDeadGroup.id);
      await tx.group.update({ where: { id: dead.id }, data: { status: 'inactive' } });
      await assignApplication(tx, appId, { type: 'user', id: userId });
      await assignApplication(tx, appId, { type: 'group', id: group.id });
      await assignApplication(tx, appId, { type: 'group', id: dead.id });
      await assignApplication(tx, appId, { type: 'orgUnit', id: parent.id });
      return [userId, inUnit.id, inClosed.id, viaGroup.id, viaDeadGroup.id, nobody.id];
    });
    const bulk = await withTenant(tenantId, (tx) => assignedUserIdsForApplication(tx, appId));
    for (const id of ids) {
      const single = await withTenant(tenantId, (tx) => isApplicationAssigned(tx, id, appId));
      expect(bulk.has(id), id).toBe(single);
    }
  });

  it('loads a snapshot of assigned people only', async () => {
    await withTenant(tenantId, async (tx) => {
      await upsertLdapConfig(tx, appId, { baseDn: 'dc=acme,dc=syntra', baseDnNormalized: 'dc=acme,dc=syntra', attributeMapping: { mail: 'email' } });
      await assignApplication(tx, appId, { type: 'user', id: userId });
      await createUser(tx, { login: 'other', email: 'other@acme.test', displayName: 'Other' });
    });
    const snapshot = await withTenant(tenantId, (tx) => loadLdapDirectory(tx, appId));
    expect(snapshot?.people.map((p) => p.login)).toEqual(['jane']);
    expect(snapshot?.people[0]).toMatchObject({ givenName: 'Jane', familyName: 'Doe' });
  });
});
