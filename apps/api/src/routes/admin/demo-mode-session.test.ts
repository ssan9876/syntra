import { describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  issueApiToken,
  setPasswordHash,
} from '@syntra/core';
import { buildTestApp, TEST_HOST } from '../../test-support.js';

/**
 * Demo mode (`SYNTRA_DEMO=1`) with a signed-in administrator: sign-in and
 * every read keep working, the refused actions answer `403 demo-mode`, and
 * the same actions go through when demo mode is off. The route-by-route
 * refusal, without a database, is `src/demo-mode.test.ts`.
 */

const PASSWORD = 'a-long-enough-password';
const PASSWORD_HASH = await hashPassword(PASSWORD);

async function setup(demo: boolean) {
  const ctx = await buildTestApp(demo ? { env: { SYNTRA_DEMO: '1' } } : {});
  await ctx.app.ready();
  const { admin, svc } = await withTenant(ctx.tenantId, async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Admin' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    const role = await createRole(tx, 'Demo admin', [
      PERMISSIONS.TENANT_MANAGE,
      PERMISSIONS.TOKEN_MANAGE,
      PERMISSIONS.AUDIT_READ,
      PERMISSIONS.DIRECTORY_READ,
    ]);
    await assignRole(tx, admin.id, role.id);
    const svc = await createUser(tx, { login: 'svc', email: 'svc@acme.test', displayName: 'Service' });
    return { admin, svc };
  });

  const login = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: TEST_HOST },
    payload: { login: 'admin', password: PASSWORD },
  });
  expect(login.statusCode).toBe(200);
  let token = login.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: TEST_HOST, cookie: `syntra_session=${token}` },
    payload: { password: PASSWORD },
  });
  expect(up.statusCode).toBe(200);
  token = up.cookies.find((c) => c.name === 'syntra_session')!.value;
  const cookie = `syntra_session=${token}`;

  const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    ctx.app.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie },
      ...(payload === undefined ? {} : { payload }),
    });
  return { ctx, admin, svc, call };
}

describe('demo mode with a signed-in administrator', () => {
  it('signs in and answers every read', async () => {
    const { svc, call } = await setup(true);
    for (const url of [
      '/api/auth/session',
      '/api/admin/break-glass',
      '/api/admin/break-glass/status',
      '/api/admin/credentials',
      `/api/admin/users/${svc.id}/tokens`,
      '/api/admin/users',
    ]) {
      const res = await call('GET', url);
      expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
    }
  });

  it('refuses a new API token in demo mode and issues one otherwise', async () => {
    const on = await setup(true);
    const refused = await on.call('POST', `/api/admin/users/${on.svc.id}/tokens`, { name: 'SCIM', scopes: [] });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ type: 'https://syntra.dev/problems/demo-mode', action: 'api_token' });

    const off = await setup(false);
    const issued = await off.call('POST', `/api/admin/users/${off.svc.id}/tokens`, { name: 'SCIM', scopes: [] });
    expect(issued.statusCode).toBe(201);
  });

  it('still revokes an API token in demo mode', async () => {
    const { ctx, svc, call } = await setup(true);
    const existing = await withTenant(ctx.tenantId, (tx) =>
      issueApiToken(tx, { userId: svc.id, name: 'old', scopes: [], expiresAt: null, createdBy: null }),
    );
    const res = await call('DELETE', `/api/admin/users/${svc.id}/tokens/${existing.id}`);
    expect(res.statusCode).toBe(204);
  });

  it('refuses a break-glass settings change in demo mode and applies it otherwise', async () => {
    const on = await setup(true);
    const refused = await on.call('PUT', '/api/admin/break-glass/settings', { activationDelayMinutes: 30 });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ type: 'https://syntra.dev/problems/demo-mode', action: 'break_glass' });

    const off = await setup(false);
    const applied = await off.call('PUT', '/api/admin/break-glass/settings', { activationDelayMinutes: 30 });
    expect(applied.body).not.toContain('/problems/demo-mode');
    expect(applied.statusCode).toBeLessThan(500);
  });

  it('refuses a credential metadata change in demo mode and handles it otherwise', async () => {
    const on = await setup(true);
    const refused = await on.call('PATCH', '/api/admin/credentials/unknown-key', { note: 'demo' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ type: 'https://syntra.dev/problems/demo-mode', action: 'credential' });

    const off = await setup(false);
    const handled = await off.call('PATCH', '/api/admin/credentials/unknown-key', { note: 'demo' });
    expect(handled.body).not.toContain('/problems/demo-mode');
    expect(handled.statusCode).toBeLessThan(500);
  });

  it('refuses taking a backup in demo mode and handles it otherwise', async () => {
    const on = await setup(true);
    const refused = await on.call('POST', '/api/admin/backups', {});
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ type: 'https://syntra.dev/problems/demo-mode', action: 'backup' });

    const off = await setup(false);
    const handled = await off.call('POST', '/api/admin/backups', {});
    expect(handled.body).not.toContain('/problems/demo-mode');
  });

  it('refuses installing an update in demo mode and handles it otherwise', async () => {
    const on = await setup(true);
    const refused = await on.call('POST', '/api/admin/update', { version: '9.9.9' });
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ type: 'https://syntra.dev/problems/demo-mode', action: 'update' });

    const off = await setup(false);
    const handled = await off.call('POST', '/api/admin/update', { version: '9.9.9' });
    expect(handled.body).not.toContain('/problems/demo-mode');
  });
});
