import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  assignRole,
  createRole,
  createUser,
  getSecret,
  hashPassword,
  localMasterKeyProvider,
  putSecret,
  setPasswordHash,
} from '@syntra/core';
import { buildTestApp } from '../../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
// The HR-source connector, replaced, so a rotation can be verified without an
// SFTP server. The same seam credentials.test.ts uses.
const connectorFor = vi.hoisted(() => vi.fn());
vi.mock('@syntra/connectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@syntra/connectors')>()),
  personSourceConnectorFor: connectorFor,
}));

const PASSWORD = 'a-long-enough-password';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const REASON = 'Bind account password rotated by the directory team';
const OLD = 'old-bind-password';
const NEW = 'new-bind-password';
const SOURCE_SECRET = 'source.ldap.bind';
const HR_SECRET = 'personSource.hr.credential';
// The key `buildTestApp` configures, so a secret sealed here opens there.
const provider = localMasterKeyProvider(Buffer.alloc(32, 7));
const LDAP_CONFIG = {
  url: 'ldap://127.0.0.1:9',
  bindDn: 'cn=admin,dc=acme,dc=test',
  userSearchBase: 'ou=Shared,dc=acme,dc=test',
  groupSearchBase: 'ou=Shared,dc=acme,dc=test',
  userFilter: '(objectClass=inetOrgPerson)',
  groupFilter: '(objectClass=groupOfNames)',
  anchorAttribute: 'entryUUID',
};

let sourceId: string;
let hrSourceId: string;
let approverId: string;

async function seed() {
  await withTenant(ctx.tenantId, async (tx) => {
    const owner = await createRole(tx, 'Owner', [PERMISSIONS.TENANT_MANAGE, PERMISSIONS.SYNC_MANAGE, PERMISSIONS.SYNC_READ]);
    const settings = await createRole(tx, 'Settings only', [PERMISSIONS.TENANT_MANAGE]);
    for (const login of ['requester', 'approver', 'settings']) {
      const user = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login });
      await setPasswordHash(tx, user.id, PASSWORD_HASH);
      await assignRole(tx, user.id, login === 'settings' ? settings.id : owner.id);
      if (login === 'approver') approverId = user.id;
    }
    const source = await tx.directorySource.create({
      data: { tenantId: ctx.tenantId, name: 'Corporate LDAP', config: LDAP_CONFIG, secretName: SOURCE_SECRET },
    });
    await putSecret(tx, provider, SOURCE_SECRET, OLD);
    sourceId = source.id;
    const hr = await tx.personSource.create({
      data: {
        tenantId: ctx.tenantId, name: 'HR nightly', type: 'sftpDelimited', feedMode: 'snapshot',
        config: { host: 'sftp.example.test', username: 'syntra', path: '/out/people.csv' },
        secretName: HR_SECRET,
      },
    });
    await putSecret(tx, provider, HR_SECRET, OLD);
    hrSourceId = hr.id;
  });
}

async function adminCookie(login: string) {
  const res = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: ctx.host }, payload: { login, password: PASSWORD } });
  const portal = res.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST', url: '/api/auth/elevate', headers: { host: ctx.host, cookie: `syntra_session=${portal}` }, payload: { password: PASSWORD },
  });
  return `syntra_session=${up.cookies.find((c) => c.name === 'syntra_session')!.value}`;
}

const call = (cookie: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown, reason?: string) =>
  ctx.app.inject({
    method, url,
    headers: { host: ctx.host, cookie, ...(reason ? { 'x-syntra-change-reason': encodeURIComponent(reason) } : {}) },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const hold = async (cookie: string) => {
  const res = await call(cookie, 'PUT', '/api/admin/change-control/policy', { classes: ['source_credentials'] });
  expect(res.statusCode).toBe(200);
};

const decide = (cookie: string, id: string, verb: 'approve' | 'reject' | 'withdraw', payload: unknown = {}) =>
  call(cookie, 'POST', `/api/admin/change-control/requests/${id}/${verb}`, payload);

const secret = (name: string) => withTenant(ctx.tenantId, (tx) => getSecret(tx, provider, name));
const heldSecrets = () =>
  withTenant(ctx.tenantId, (tx) => tx.secret.count({ where: { name: { startsWith: 'change-request:' } } }));
const requests = () => withTenant(ctx.tenantId, (tx) => tx.privilegedChangeRequest.findMany());

beforeEach(async () => {
  connectorFor.mockReset();
  connectorFor.mockReturnValue({ test: async () => ({ ok: true, message: 'connected' }) });
  ctx = await buildTestApp();
  await ctx.app.ready();
  await seed();
});
afterEach(async () => {
  await ctx.app.close();
});

describe('a directory source update while source credentials are held', () => {
  it('saves an update that leaves the credential and the connection alone', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const res = await call(requester, 'PATCH', `/api/admin/sources/${sourceId}`, { enabled: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().enabled).toBe(false);
    expect(await requests()).toHaveLength(0);
  });

  it('asks for a reason, holds the bind password in the vault, and replaces it when a second administrator approves', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);

    const bare = await call(requester, 'PATCH', `/api/admin/sources/${sourceId}`, { bindPassword: NEW });
    expect(bare.statusCode).toBe(409);
    expect(bare.json().type).toContain('change-approval-required');
    expect(bare.json().changeClass).toBe('source_credentials');

    const held = await call(requester, 'PATCH', `/api/admin/sources/${sourceId}`, { bindPassword: NEW, enabled: false }, REASON);
    expect(held.statusCode, held.body).toBe(202);
    const requestId = held.json().changeRequestId as string;
    expect(held.json().changeRequest.summary).toBe('Directory source "Corporate LDAP": replace the credential');
    expect(await secret(SOURCE_SECRET)).toBe(OLD);
    const [row] = await requests();
    expect(JSON.stringify(row)).not.toContain(NEW);
    expect(row!.proposed).toMatchObject({ id: sourceId, secretHeld: true, patch: { enabled: false } });
    expect(await heldSecrets()).toBe(1);

    expect((await decide(requester, requestId, 'approve')).statusCode).toBe(403);
    expect((await decide(await adminCookie('settings'), requestId, 'approve')).statusCode).toBe(403);

    const approved = await decide(await adminCookie('approver'), requestId, 'approve');
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().result).toEqual({ sourceId, credentialReplaced: true });
    expect(await secret(SOURCE_SECRET)).toBe(NEW);
    expect(await heldSecrets()).toBe(0);
    const source = await withTenant(ctx.tenantId, (tx) => tx.directorySource.findUniqueOrThrow({ where: { id: sourceId } }));
    expect(source.enabled).toBe(false);

    const events = await withTenant(ctx.tenantId, (tx) => tx.auditEvent.findMany({ where: { action: 'source.update', targetId: sourceId } }));
    expect(events).toHaveLength(1);
    expect(events[0]!.actorUserId).toBe(approverId);
  });

  it('holds a change of connection settings, and deletes nothing when it is rejected', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const held = await call(requester, 'PATCH', `/api/admin/sources/${sourceId}`, { config: { ...LDAP_CONFIG, url: 'ldap://127.0.0.1:10' } }, REASON);
    expect(held.statusCode, held.body).toBe(202);
    expect(held.json().changeRequest.summary).toBe('Directory source "Corporate LDAP": change the connection settings');

    expect((await decide(await adminCookie('approver'), held.json().changeRequestId, 'reject', { note: 'Wrong host' })).statusCode).toBe(200);
    const source = await withTenant(ctx.tenantId, (tx) => tx.directorySource.findUniqueOrThrow({ where: { id: sourceId } }));
    expect(source.config).toMatchObject({ url: LDAP_CONFIG.url });
    expect(await secret(SOURCE_SECRET)).toBe(OLD);
  });

  it('refuses an update the direct route would refuse, and holds nothing', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    await withTenant(ctx.tenantId, (tx) =>
      tx.directorySource.create({ data: { tenantId: ctx.tenantId, name: 'Lab LDAP', config: LDAP_CONFIG, secretName: 'source.lab.bind' } }),
    );
    const res = await call(requester, 'PATCH', `/api/admin/sources/${sourceId}`, { bindPassword: NEW, name: 'Lab LDAP' }, REASON);
    expect(res.statusCode).toBe(409);
    expect(res.json().type).toContain('conflict');
    expect(await requests()).toHaveLength(0);
    expect(await heldSecrets()).toBe(0);
  });
});

describe('an HR source while source credentials are held', () => {
  it('holds a new credential and replaces it when a second administrator approves', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);

    const held = await call(requester, 'PATCH', `/api/admin/person-sources/${hrSourceId}`, { credential: NEW }, REASON);
    expect(held.statusCode, held.body).toBe(202);
    expect(held.json().changeRequest.summary).toBe('HR source "HR nightly": replace the credential');
    expect(await secret(HR_SECRET)).toBe(OLD);
    expect(JSON.stringify(await requests())).not.toContain(NEW);

    const approved = await decide(await adminCookie('approver'), held.json().changeRequestId, 'approve');
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().result).toEqual({ sourceId: hrSourceId, credentialReplaced: true });
    expect(await secret(HR_SECRET)).toBe(NEW);
    expect(await heldSecrets()).toBe(0);
  });

  it('withdrawing the request deletes the held credential', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const held = await call(requester, 'PATCH', `/api/admin/person-sources/${hrSourceId}`, { credential: NEW }, REASON);
    expect(await heldSecrets()).toBe(1);
    expect((await decide(requester, held.json().changeRequestId, 'withdraw')).statusCode).toBe(200);
    expect(await heldSecrets()).toBe(0);
    expect(await secret(HR_SECRET)).toBe(OLD);
  });

  it('answers 404 for a source that does not exist, and holds nothing', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const missing = `${hrSourceId.slice(0, -1)}${hrSourceId.endsWith('0') ? '1' : '0'}`;
    const res = await call(requester, 'PATCH', `/api/admin/person-sources/${missing}`, { credential: NEW }, REASON);
    expect(res.statusCode).toBe(404);
    expect(await requests()).toHaveLength(0);
  });

  it('holds the cut-over of a staged rotation', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const staged = await call(requester, 'POST', '/api/admin/credentials/rotations', { systemKind: 'person_source', systemId: hrSourceId, secret: NEW });
    expect(staged.statusCode, staged.body).toBe(201);
    const rotationId = staged.json().id as string;
    expect((await call(requester, 'POST', `/api/admin/credentials/rotations/${rotationId}/verify`)).statusCode).toBe(200);

    const held = await call(requester, 'POST', `/api/admin/credentials/rotations/${rotationId}/cutover`, undefined, REASON);
    expect(held.statusCode, held.body).toBe(202);
    expect(held.json().changeRequest.summary).toBe('HR source "HR nightly": make the staged credential live');
    expect(await secret(HR_SECRET)).toBe(OLD);

    const approved = await decide(await adminCookie('approver'), held.json().changeRequestId, 'approve');
    expect(approved.statusCode, approved.body).toBe(200);
    expect(approved.json().result).toEqual({ rotationId, sourceId: hrSourceId, status: 'cut_over' });
    expect(await secret(HR_SECRET)).toBe(NEW);
  });
});
