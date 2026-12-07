import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  PERMISSIONS,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  issueApiToken,
  setChangeControlPolicy,
  setPasswordHash,
  type Permission,
} from '@syntra/core';
import { changeRequestListResponse, whoamiResponse } from '@syntra/contracts';
import { buildTestApp } from '../../test-support.js';

/**
 * `GET /whoami` and `GET /change-requests`: what the `syntra` CLI reads to
 * say who a token is and to follow the changes it asked for.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let cookie: string;
let adminId: string;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  adminId = await withTenant(ctx.tenantId, async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    await assignRole(tx, admin.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);
    return admin.id;
  });
  const login = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login: 'admin', password: PASSWORD },
  });
  const portal = login.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${portal}` },
    payload: { password: PASSWORD },
  });
  cookie = up.cookies.find((c) => c.name === 'syntra_session')!.value;
});

const tokenFor = (login: string, scopes: string[], permissions: readonly Permission[] = OWNER_PERMISSIONS) =>
  withTenant(ctx.tenantId, async (tx) => {
    const svc = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login, kind: 'service' });
    await assignRole(tx, svc.id, (await createRole(tx, `${login} role`, [...permissions])).id);
    return (await issueApiToken(tx, { userId: svc.id, name: `${login} token`, scopes, expiresAt: null, createdBy: null })).token;
  });

const asToken = (token: string, method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}) =>
  ctx.app.inject({
    method,
    url,
    headers: { host: ctx.host, authorization: `Bearer ${token}`, ...headers },
    ...(payload === undefined ? {} : { payload }),
  });

describe('GET /api/admin/whoami', () => {
  it('names the account, tenant and token, and the permissions it carries', async () => {
    const token = await tokenFor('svc-ci', [PERMISSIONS.IDENTITY_READ]);
    const res = await asToken(token, 'GET', '/api/admin/whoami');
    expect(res.statusCode).toBe(200);
    const body = whoamiResponse.parse(res.json());
    expect(body.account).toMatchObject({ login: 'svc-ci', kind: 'service' });
    expect(body.credential).toMatchObject({ kind: 'token', tokenName: 'svc-ci token', scopes: [PERMISSIONS.IDENTITY_READ] });
    // Scopes narrow the account's roles.
    expect(body.permissions).toEqual([PERMISSIONS.IDENTITY_READ]);
    expect(res.body).not.toContain(token);
  });

  it('gives an unscoped token its account’s full authority', async () => {
    const token = await tokenFor('svc-read', [], [PERMISSIONS.IDENTITY_READ, PERMISSIONS.PROVISION_READ]);
    const body = whoamiResponse.parse((await asToken(token, 'GET', '/api/admin/whoami')).json());
    expect(body.credential.scopes).toEqual([]);
    expect(body.permissions).toEqual([PERMISSIONS.IDENTITY_READ, PERMISSIONS.PROVISION_READ].sort());
  });

  it('answers a console session too', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/admin/whoami',
      headers: { host: ctx.host, cookie: `syntra_session=${cookie}` },
    });
    expect(res.statusCode).toBe(200);
    const body = whoamiResponse.parse(res.json());
    expect(body.credential).toMatchObject({ kind: 'session', tokenId: null });
    expect(body.account.id).toBe(adminId);
  });

  it('refuses no token and a wrong one', async () => {
    expect((await ctx.app.inject({ method: 'GET', url: '/api/admin/whoami', headers: { host: ctx.host } })).statusCode).toBe(401);
    expect((await asToken(`syntra_pat_${'x'.repeat(43)}`, 'GET', '/api/admin/whoami')).statusCode).toBe(401);
  });
});

describe('GET /api/admin/change-requests', () => {
  it("lists the caller's own held changes and none of anyone else's", async () => {
    await withTenant(ctx.tenantId, (tx) =>
      setChangeControlPolicy(tx, ['webhook_endpoint'], { actorUserId: adminId, sourceIp: null }),
    );
    const mine = await tokenFor('svc-terraform', []);
    const other = await tokenFor('svc-other', []);
    const hook = (name: string) => ({ name, url: 'https://hooks.example.com/syntra', events: [] });

    const held = await asToken(mine, 'POST', '/api/admin/webhooks', hook('Ticketing'), { 'x-syntra-change-reason': 'CHG-1: ticketing webhook' });
    expect(held.statusCode, held.body).toBe(202);
    const { changeRequestId } = held.json() as { changeRequestId: string };
    expect((await asToken(other, 'POST', '/api/admin/webhooks', hook('Other'), { 'x-syntra-change-reason': 'CHG-2: second webhook' })).statusCode).toBe(202);

    const list = changeRequestListResponse.parse((await asToken(mine, 'GET', '/api/admin/change-requests')).json());
    expect(list.requests.map((r) => r.id)).toEqual([changeRequestId]);
    expect(list.requests[0]).toMatchObject({ status: 'pending', changeClass: 'webhook_endpoint' });

    const applied = changeRequestListResponse.parse((await asToken(mine, 'GET', '/api/admin/change-requests?status=applied')).json());
    expect(applied.requests).toEqual([]);
    expect((await asToken(mine, 'GET', '/api/admin/change-requests?status=bogus')).statusCode).toBe(400);
  });
});
