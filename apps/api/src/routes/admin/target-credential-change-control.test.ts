import { createHash } from 'node:crypto';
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
  stableStringify,
} from '@syntra/core';
import { buildTestApp } from '../../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
// The HR-feed connector, replaced, so a rotation for a feed can be verified
// without an SFTP server. The same seam credentials.test.ts uses.
const connectorFor = vi.hoisted(() => vi.fn());
vi.mock('@syntra/connectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@syntra/connectors')>()),
  personSourceConnectorFor: connectorFor,
}));

const PASSWORD = 'a-long-enough-password';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const REASON = 'Service account password rotated by the directory team';
const OLD = 'old-bind-password';
const NEW = 'new-bind-password';
const TARGET_SECRET = 'target.ad.bind';
// The key `buildTestApp` configures, so a secret sealed here opens there.
const provider = localMasterKeyProvider(Buffer.alloc(32, 7));
const AD_CONFIG = {
  url: 'ldaps://127.0.0.1:9',
  tlsMode: 'ldaps',
  rejectUnauthorized: false,
  bindDn: 'CN=svc,DC=acme,DC=test',
  baseDn: 'OU=Users,DC=acme,DC=test',
  entitlementSearchBase: 'OU=Groups,DC=acme,DC=test',
  archiveContainer: 'OU=Archive,DC=acme,DC=test',
};

let targetId: string;
let approverId: string;

async function seed() {
  await withTenant(ctx.tenantId, async (tx) => {
    const owner = await createRole(tx, 'Owner', [
      PERMISSIONS.TENANT_MANAGE,
      PERMISSIONS.PROVISION_MANAGE,
      PERMISSIONS.PROVISION_READ,
      PERMISSIONS.SYNC_MANAGE,
    ]);
    const settings = await createRole(tx, 'Settings only', [PERMISSIONS.TENANT_MANAGE]);
    for (const login of ['requester', 'approver', 'settings']) {
      const user = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login });
      await setPasswordHash(tx, user.id, PASSWORD_HASH);
      await assignRole(tx, user.id, login === 'settings' ? settings.id : owner.id);
      if (login === 'approver') approverId = user.id;
    }
    const target = await tx.targetSystem.create({
      data: { tenantId: ctx.tenantId, name: 'AD', type: 'activeDirectory', config: AD_CONFIG, secretName: TARGET_SECRET },
    });
    await putSecret(tx, provider, TARGET_SECRET, OLD);
    targetId = target.id;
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
  const res = await call(cookie, 'PUT', '/api/admin/change-control/policy', { classes: ['target_credentials'] });
  expect(res.statusCode).toBe(200);
};

const decide = (cookie: string, id: string, verb: 'approve' | 'reject' | 'withdraw', payload: unknown = {}) =>
  call(cookie, 'POST', `/api/admin/change-control/requests/${id}/${verb}`, payload);

const liveSecret = () => withTenant(ctx.tenantId, (tx) => getSecret(tx, provider, TARGET_SECRET));
const heldSecrets = () =>
  withTenant(ctx.tenantId, (tx) => tx.secret.count({ where: { name: { startsWith: 'change-request:' } } }));
const requests = () => withTenant(ctx.tenantId, (tx) => tx.privilegedChangeRequest.findMany());
const target = () => withTenant(ctx.tenantId, (tx) => tx.targetSystem.findUniqueOrThrow({ where: { id: targetId } }));

/** A rotation for the target, staged through the API and marked as tested. */
async function verifiedRotation(cookie: string): Promise<string> {
  const staged = await call(cookie, 'POST', '/api/admin/credentials/rotations', { systemKind: 'target', systemId: targetId, secret: NEW });
  expect(staged.statusCode).toBe(201);
  const id = staged.json().id as string;
  await withTenant(ctx.tenantId, async (tx) => {
    const saved = await tx.targetSystem.findUniqueOrThrow({ where: { id: targetId }, select: { config: true } });
    await tx.credentialRotation.update({
      where: { id },
      data: {
        status: 'verified',
        verificationOk: true,
        verifiedAt: new Date(),
        verificationFingerprint: createHash('sha256').update(stableStringify(saved.config)).digest('hex'),
      },
    });
  });
  return id;
}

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

describe('a target update while target system credentials are not held', () => {
  it('replaces the credential at once', async () => {
    const requester = await adminCookie('requester');
    const res = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { bindPassword: NEW });
    expect(res.statusCode).toBe(204);
    expect(await liveSecret()).toBe(NEW);
    expect(await requests()).toHaveLength(0);
  });
});

describe('a target update while target system credentials are held', () => {
  it('saves an update that leaves the credential and the connection alone', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const res = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { enabled: false });
    expect(res.statusCode).toBe(204);
    expect((await target()).enabled).toBe(false);
    expect(await requests()).toHaveLength(0);
  });

  it('asks for a reason, holds the credential in the vault, and replaces it when a second administrator approves', async () => {
    const requester = await adminCookie('requester');
    const approver = await adminCookie('approver');
    await hold(requester);

    const bare = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { bindPassword: NEW });
    expect(bare.statusCode).toBe(409);
    expect(bare.json().type).toContain('change-approval-required');
    expect(bare.json().changeClass).toBe('target_credentials');
    expect(await requests()).toHaveLength(0);

    const held = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { bindPassword: NEW, enabled: false }, REASON);
    expect(held.statusCode).toBe(202);
    const requestId = held.json().changeRequestId as string;
    expect(held.json().changeRequest.summary).toBe('Target "AD": replace the credential');

    // Nothing applied, and the credential is in the vault, not on the request.
    expect(await liveSecret()).toBe(OLD);
    expect((await target()).enabled).toBe(true);
    const [row] = await requests();
    expect(JSON.stringify(row)).not.toContain(NEW);
    expect(row!.proposed).toMatchObject({ id: targetId, secretHeld: true, patch: { enabled: false } });
    expect(await heldSecrets()).toBe(1);

    expect((await decide(requester, requestId, 'approve')).statusCode).toBe(403);
    expect((await decide(await adminCookie('settings'), requestId, 'approve')).statusCode).toBe(403);
    expect(await liveSecret()).toBe(OLD);

    const approved = await decide(approver, requestId, 'approve');
    expect(approved.statusCode).toBe(200);
    expect(approved.json().result).toEqual({ targetId, credentialReplaced: true });
    expect(JSON.stringify(approved.json())).not.toContain(NEW);
    expect(await liveSecret()).toBe(NEW);
    expect((await target()).enabled).toBe(false);
    expect(await heldSecrets()).toBe(0);

    // Audited as the approver's write, and the new credential was tried.
    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'provision.target.update', targetId } }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.actorUserId).toBe(approverId);
    expect((events[0]!.payload as { credentialReplaced: boolean }).credentialReplaced).toBe(true);
    const checks = await withTenant(ctx.tenantId, (tx) => tx.connectionReadinessCheck.findMany({ where: { systemId: targetId } }));
    expect(checks).toHaveLength(1);
    expect(checks[0]!.message).toContain('credential rotated');
  });

  it('holds a change of connection settings that keeps the saved credential', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const config = { ...AD_CONFIG, url: 'ldaps://127.0.0.1:10' };
    const held = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { config }, REASON);
    expect(held.statusCode, held.body).toBe(202);
    expect(held.json().changeRequest.summary).toBe('Target "AD": change the connection settings');
    expect(await heldSecrets()).toBe(0);
    expect((await target()).config).toMatchObject({ url: AD_CONFIG.url });

    const approved = await decide(await adminCookie('approver'), held.json().changeRequestId, 'approve');
    expect(approved.statusCode).toBe(200);
    expect((await target()).config).toMatchObject({ url: config.url });
    expect(await liveSecret()).toBe(OLD);
  });

  it('refuses an update the direct route would refuse, and holds nothing', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const res = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { bindPassword: NEW, orgUnitRootDn: 'OU=People,DC=other,DC=test' }, REASON);
    expect(res.statusCode, res.body).toBe(422);
    expect(res.json().type).toContain('invalid-org-unit-root');
    expect(await requests()).toHaveLength(0);
    expect(await heldSecrets()).toBe(0);
    expect(await liveSecret()).toBe(OLD);
  });

  it('deletes the held credential when the request is rejected or withdrawn', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);

    const first = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { bindPassword: NEW }, REASON);
    expect((await decide(await adminCookie('approver'), first.json().changeRequestId, 'reject', { note: 'Use the rotation workflow' })).statusCode).toBe(200);
    expect(await heldSecrets()).toBe(0);

    const second = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { bindPassword: NEW }, REASON);
    expect(await heldSecrets()).toBe(1);
    expect((await decide(requester, second.json().changeRequestId, 'withdraw')).statusCode).toBe(200);
    expect(await heldSecrets()).toBe(0);
    expect(await liveSecret()).toBe(OLD);
  });

  it('refuses to approve once the target changed underneath the request', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const held = await call(requester, 'PATCH', `/api/admin/targets/${targetId}`, { bindPassword: NEW }, REASON);
    await withTenant(ctx.tenantId, (tx) => tx.targetSystem.update({ where: { id: targetId }, data: { name: 'AD (old forest)' } }));

    const approved = await decide(await adminCookie('approver'), held.json().changeRequestId, 'approve');
    expect(approved.statusCode).toBe(409);
    expect(await liveSecret()).toBe(OLD);
    expect(await heldSecrets()).toBe(0);
  });
});

describe('a rotation cut-over while target system credentials are held', () => {
  it('is held for a target and made live by a second administrator', async () => {
    const requester = await adminCookie('requester');
    const approver = await adminCookie('approver');
    await hold(requester);
    const rotationId = await verifiedRotation(requester);

    const bare = await call(requester, 'POST', `/api/admin/credentials/rotations/${rotationId}/cutover`);
    expect(bare.statusCode).toBe(409);
    expect(bare.json().type).toContain('change-approval-required');

    const held = await call(requester, 'POST', `/api/admin/credentials/rotations/${rotationId}/cutover`, undefined, REASON);
    expect(held.statusCode).toBe(202);
    expect(held.json().changeRequest.summary).toBe('Target "AD": make the staged credential live');
    expect(await liveSecret()).toBe(OLD);

    expect((await decide(requester, held.json().changeRequestId, 'approve')).statusCode).toBe(403);
    const approved = await decide(approver, held.json().changeRequestId, 'approve');
    expect(approved.statusCode).toBe(200);
    expect(approved.json().result).toEqual({ rotationId, targetId, status: 'cut_over' });
    expect(await liveSecret()).toBe(NEW);
    const rotation = await withTenant(ctx.tenantId, (tx) => tx.credentialRotation.findUniqueOrThrow({ where: { id: rotationId } }));
    expect(rotation.status).toBe('cut_over');
    expect(rotation.cutOverByUserId).toBe(approverId);
  });

  it('refuses a rotation that has not passed its test, and holds nothing', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const staged = await call(requester, 'POST', '/api/admin/credentials/rotations', { systemKind: 'target', systemId: targetId, secret: NEW });
    const res = await call(requester, 'POST', `/api/admin/credentials/rotations/${staged.json().id}/cutover`, undefined, REASON);
    expect(res.statusCode).toBe(409);
    expect(res.json().type).toContain('rotation-not-verified');
    expect(await requests()).toHaveLength(0);
  });

  it('does not hold the cut-over of an HR feed', async () => {
    const requester = await adminCookie('requester');
    await hold(requester);
    const sourceId = await withTenant(ctx.tenantId, async (tx) => {
      const source = await tx.personSource.create({
        data: {
          tenantId: ctx.tenantId, name: 'HR nightly', type: 'sftpDelimited', feedMode: 'snapshot',
          config: { host: 'sftp.example.test', username: 'syntra', path: '/out/people.csv' },
          secretName: 'personSource.hr.credential',
        },
      });
      await putSecret(tx, provider, 'personSource.hr.credential', 'old-password');
      return source.id;
    });
    const staged = await call(requester, 'POST', '/api/admin/credentials/rotations', { systemKind: 'person_source', systemId: sourceId, secret: 'new-password' });
    expect(staged.statusCode).toBe(201);
    const id = staged.json().id as string;
    expect((await call(requester, 'POST', `/api/admin/credentials/rotations/${id}/verify`)).statusCode).toBe(200);
    const cut = await call(requester, 'POST', `/api/admin/credentials/rotations/${id}/cutover`);
    expect(cut.statusCode).toBe(200);
    expect(cut.json().status).toBe('cut_over');
    expect(await requests()).toHaveLength(0);
  });
});
