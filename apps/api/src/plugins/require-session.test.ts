import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import { BACKGROUND_REQUEST_HEADER } from '@syntra/contracts';
import { assignRole, createBuiltInRoles, createSession, createUser } from '@syntra/core';
import { buildTestApp, TEST_HOST } from '../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let cookie: string;

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  cookie = await withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'A' });
    const existing = await tx.role.findFirst({ where: { systemKey: 'owner' } });
    await assignRole(tx, user.id, (existing ?? (await createBuiltInRoles(tx)).owner).id);
    const session = await createSession(
      tx,
      {
        status: 'allow', userId: user.id, mayElevate: true,
        scope: 'admin', applicationId: null, satisfiedFactor: null,
      },
      { ip: null, userAgent: null },
    );
    return `syntra_session=${session.token}`;
  });
});

const stale = new Date(Date.now() - 10 * 60 * 1000);
const lastSeenAt = async () =>
  (await withTenant(ctx.tenantId, (tx) => tx.session.findFirst()))!.lastSeenAt.getTime();

const get = (headers: Record<string, string> = {}) =>
  ctx.app.inject({
    method: 'GET',
    url: '/api/admin/restore-hold',
    headers: { host: TEST_HOST, cookie, ...headers },
  });

describe('session activity', () => {
  it('is not recorded for a console poll', async () => {
    await withTenant(ctx.tenantId, (tx) => tx.session.updateMany({ data: { lastSeenAt: stale } }));

    const res = await get({ [BACKGROUND_REQUEST_HEADER]: '1' });

    expect(res.statusCode).toBe(200);
    expect(await lastSeenAt()).toBe(stale.getTime());
  });

  it('is recorded for anything else', async () => {
    await withTenant(ctx.tenantId, (tx) => tx.session.updateMany({ data: { lastSeenAt: stale } }));

    expect((await get()).statusCode).toBe(200);
    expect(await lastSeenAt()).toBeGreaterThan(stale.getTime());
  });

  it('lets an unattended session reach its idle timeout while it polls', async () => {
    const idle = new Date(Date.now() - 16 * 60 * 1000);
    await withTenant(ctx.tenantId, (tx) => tx.session.updateMany({ data: { lastSeenAt: idle } }));

    expect((await get({ [BACKGROUND_REQUEST_HEADER]: '1' })).statusCode).toBe(401);
  });
});
