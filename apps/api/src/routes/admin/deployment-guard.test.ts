import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import {
  assignRole,
  createBuiltInRoles,
  createSession,
  createUser,
  issueApiToken,
  PERMISSIONS,
  STEP_UP_MAX_AGE_MS,
} from '@syntra/core';
import { buildTestApp, TEST_HOST } from '../../test-support.js';
import { routeRefusesTokens } from '../../plugins/bearer-token.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
});

/** An Owner of the test tenant with an admin session, optionally elevated long ago. */
async function owner(options: { stale?: boolean } = {}) {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, {
      login: `owner-${Math.random().toString(36).slice(2, 8)}`,
      email: `owner-${Math.random().toString(36).slice(2, 8)}@acme.test`,
      displayName: 'Owner',
    });
    const existing = await tx.role.findFirst({ where: { systemKey: 'owner' } });
    const role = existing ?? (await createBuiltInRoles(tx)).owner;
    await assignRole(tx, user.id, role.id);
    const session = await createSession(
      tx,
      {
        status: 'allow', userId: user.id, mayElevate: true,
        scope: 'admin', applicationId: null, satisfiedFactor: null,
      },
      { ip: null, userAgent: null },
    );
    if (options.stale) {
      await tx.session.updateMany({
        where: { userId: user.id },
        data: { createdAt: new Date(Date.now() - STEP_UP_MAX_AGE_MS - 60_000) },
      });
    }
    return { user, cookie: `syntra_session=${session.token}` };
  });
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, cookie: string, payload?: unknown) =>
  ctx.app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      cookie,
      ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const DESTRUCTIVE: Array<[method: 'POST' | 'DELETE', url: string, body?: unknown]> = [
  ['DELETE', '/api/admin/backups/syntra-20261201T000000Z'],
  ['POST', '/api/admin/backups/syntra-20261201T000000Z/download', { passphrase: 'a'.repeat(20) }],
  ['POST', '/api/admin/backups/upload', {}],
  ['POST', '/api/admin/backups/syntra-20261201T000000Z/restore', { confirm: 'syntra-20261201T000000Z' }],
  ['POST', '/api/admin/update', { version: '99.0.0' }],
  ['POST', '/api/admin/update/rollback', {}],
];

describe('backup and update operations need a fresh step-up', () => {
  it('refuses each one from an admin session elevated more than 10 minutes ago', async () => {
    const { cookie } = await owner({ stale: true });
    for (const [method, url, body] of DESTRUCTIVE) {
      const res = await call(method, url, cookie, body);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().type, `${method} ${url}`).toContain('step-up-required');
    }
    const refused = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { outcome: 'failure', action: { startsWith: 'deployment.' } } }),
    );
    expect(refused).toHaveLength(DESTRUCTIVE.length);
  });

  it('lets a fresh session past the step-up', async () => {
    const { cookie } = await owner();
    // No backup agent and no release configuration in the test app, so each
    // gets as far as its own "not configured" answer.
    const restore = await call('POST', DESTRUCTIVE[3]![1], cookie, DESTRUCTIVE[3]![2]);
    expect(restore.json().type).not.toContain('step-up-required');
    const rollback = await call('POST', '/api/admin/update/rollback', cookie, {});
    expect(rollback.statusCode).toBe(409);
  });
});

describe('machine tokens', () => {
  it('are refused at every backup and update operation that changes something', () => {
    for (const [method, url] of [
      ['POST', '/api/admin/backups'],
      ['PUT', '/api/admin/backups/schedule'],
      ['POST', '/api/admin/backups/:name/verify'],
      ['POST', '/api/admin/backups/offsite/test'],
      ['DELETE', '/api/admin/backups/:name'],
      ['POST', '/api/admin/backups/:name/download'],
      ['POST', '/api/admin/backups/upload'],
      ['POST', '/api/admin/backups/:name/restore'],
      ['POST', '/api/admin/update'],
      ['POST', '/api/admin/update/rollback'],
    ] as const) {
      expect(routeRefusesTokens(url, method), `${method} ${url}`).toBe(true);
    }
    expect(routeRefusesTokens('/api/admin/backups', 'GET')).toBe(false);
    expect(routeRefusesTokens('/api/admin/update', 'GET')).toBe(false);
  });

  it('cannot restore a backup even with deployment.manage', async () => {
    const { user } = await owner();
    const token = await withTenant(ctx.tenantId, async (tx) =>
      (
        await issueApiToken(tx, {
          userId: user.id,
          name: 'ops',
          scopes: [PERMISSIONS.DEPLOYMENT_MANAGE],
          expiresAt: null,
          createdBy: null,
        })
      ).token,
    );
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/admin/backups/syntra-20261201T000000Z/restore',
      headers: { host: TEST_HOST, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: JSON.stringify({ confirm: 'syntra-20261201T000000Z' }),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('deployment.manage outside the operator tenant', () => {
  beforeEach(async () => {
    await prisma.tenant.update({ where: { id: ctx.tenantId }, data: { operator: false } });
  });

  it('gives a new tenant Owner no deployment.manage', async () => {
    await owner();
    const role = await withTenant(ctx.tenantId, (tx) =>
      tx.role.findFirstOrThrow({ where: { systemKey: 'owner' } }),
    );
    expect(role.permissions).not.toContain(PERMISSIONS.DEPLOYMENT_MANAGE);
    expect(role.permissions).toContain(PERMISSIONS.TENANT_MANAGE);
  });

  it('refuses backups and updates to an Owner whose role still carries it', async () => {
    const { cookie } = await owner();
    await withTenant(ctx.tenantId, (tx) =>
      tx.role.updateMany({
        where: { systemKey: 'owner' },
        data: { permissions: { push: PERMISSIONS.DEPLOYMENT_MANAGE } },
      }),
    );
    expect((await call('GET', '/api/admin/backups', cookie)).statusCode).toBe(403);
    expect((await call('GET', '/api/admin/update', cookie)).statusCode).toBe(403);
    const session = await call('GET', '/api/auth/session', cookie);
    expect(session.statusCode).toBe(200);
    expect(session.json().permissions).toContain(PERMISSIONS.TENANT_MANAGE);
    expect(session.json().permissions).not.toContain(PERMISSIONS.DEPLOYMENT_MANAGE);
  });

  it('refuses it on a role and leaves it out of the catalogue', async () => {
    const { cookie } = await owner();
    const created = await call('POST', '/api/admin/roles', cookie, {
      name: 'Ops',
      description: null,
      permissions: [PERMISSIONS.DEPLOYMENT_MANAGE, PERMISSIONS.AUDIT_READ],
    });
    expect(created.statusCode).toBe(422);
    expect(created.json().type).toContain('operator-only-permission');
    expect(created.json().detail).toBe(
      'deployment.manage is not available in this tenant. Remove it and save again.',
    );

    const roles = await call('GET', '/api/admin/roles', cookie);
    expect(roles.json().catalog).not.toContain(PERMISSIONS.DEPLOYMENT_MANAGE);

    const owners = await withTenant(ctx.tenantId, (tx) =>
      tx.role.findFirstOrThrow({ where: { systemKey: 'owner' } }),
    );
    const patched = await call('PATCH', `/api/admin/roles/${owners.id}`, cookie, {
      permissions: [...owners.permissions, PERMISSIONS.DEPLOYMENT_MANAGE],
    });
    expect(patched.statusCode).toBe(422);
  });

  it('makes the platform operator preset without it', async () => {
    const { cookie } = await owner();
    const res = await call('POST', '/api/admin/roles/presets/platform-operator', cookie);
    expect(res.statusCode).toBe(201);
    expect(res.json().permissions).not.toContain(PERMISSIONS.DEPLOYMENT_MANAGE);
  });
});
