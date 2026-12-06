import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  LDAP_RECENT_BINDS,
  LDAP_THROTTLE,
  OWNER_PERMISSIONS,
  PERMISSIONS,
  authorize,
  assignApplication,
  assignRole,
  createApplication,
  createRole,
  createUser,
  hashPassword,
  issueApiToken,
  setPasswordHash,
} from '@syntra/core';
import { buildTestApp } from '../test-support.js';

/**
 * App passwords over HTTP: making one needs a fresh second-factor check, in
 * the portal and in the console, and the value is `sap_<id>_<secret>`.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let appId: string;
let svcId: string;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const db = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant(ctx.tenantId, fn);

async function signIn(login: string, stepUp = false) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login, password: PASSWORD, ...(stepUp ? { stepUp: true } : {}) },
  });
}
const cookieOf = (res: Awaited<ReturnType<typeof signIn>>) => res.cookies.find((c) => c.name === 'syntra_session')!.value;

async function elevated(login: string): Promise<string> {
  const portal = cookieOf(await signIn(login));
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${portal}` },
    payload: { password: PASSWORD },
  });
  return up.cookies.find((c) => c.name === 'syntra_session')!.value;
}

const post = (url: string, cookie: string, payload: object) =>
  ctx.app.inject({ method: 'POST', url, headers: { host: ctx.host, cookie: `syntra_session=${cookie}` }, payload });

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await db(async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    await assignRole(tx, admin.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);
    const jane = await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane' });
    await setPasswordHash(tx, jane.id, PASSWORD_HASH);
    svcId = (await createUser(tx, { login: 'svc-nas', email: 'svc@acme.test', displayName: 'NAS', kind: 'service' })).id;
    appId = (await createApplication(tx, { name: 'NAS', slug: 'nas', type: 'ldap' })).id;
    await assignApplication(tx, appId, { type: 'user', id: jane.id });
  });
  const admin = await elevated('admin');
  const put = await ctx.app.inject({
    method: 'PUT',
    url: `/api/admin/applications/${appId}/ldap`,
    headers: { host: ctx.host, cookie: `syntra_session=${admin}` },
    payload: {},
  });
  expect(put.statusCode).toBe(200);
});

describe('portal: POST /api/portal/app-passwords', () => {
  it('asks for a step-up from a session without a second factor, and audits it', async () => {
    const cookie = cookieOf(await signIn('jane'));
    const res = await post('/api/portal/app-passwords', cookie, { applicationId: appId, name: 'NAS' });
    expect(res.statusCode).toBe(403);
    expect(res.json().type).toMatch(/step-up-required$/);
    expect(await db((tx) => tx.appPassword.count())).toBe(0);
    const refusal = await db((tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'app_password.created', outcome: 'failure' } }));
    expect(refusal.payload).toMatchObject({ reason: 'step_up_required' });
  });

  it('makes one after a sign-in with a second factor, and shows it once', async () => {
    const cookie = cookieOf(await signIn('jane'));
    // As a step-up sign-in that presented a factor leaves the session.
    await db((tx) => tx.session.updateMany({ data: { satisfiedFactor: 'totp' } }));
    const res = await post('/api/portal/app-passwords', cookie, { applicationId: appId, name: 'NAS' });
    expect(res.statusCode).toBe(201);
    expect(res.json().password).toMatch(/^sap_[a-z0-9]{8}_[a-z0-9]{5}(-[a-z0-9]{5}){4}$/);
    expect(res.json().bindDn).toBe('uid=jane,ou=people,dc=acme,dc=syntra');
  });

  it('a second factor from more than ten minutes ago is not fresh', async () => {
    const cookie = cookieOf(await signIn('jane'));
    await db((tx) => tx.session.updateMany({ data: { satisfiedFactor: 'totp', createdAt: new Date(Date.now() - 11 * 60_000) } }));
    const res = await post('/api/portal/app-passwords', cookie, { applicationId: appId, name: 'NAS' });
    expect(res.statusCode).toBe(403);
  });

  it('a step-up sign-in asks for a factor even where policy does not', async () => {
    const res = await signIn('jane', true);
    expect(res.statusCode).toBe(200);
    expect(res.json().status).not.toBe('authenticated');
    expect(res.cookies.find((c) => c.name === 'syntra_session')).toBeUndefined();
  });
});

describe('console: POST /api/admin/users/:id/app-passwords', () => {
  it('makes one for a service account from a fresh elevation', async () => {
    const res = await post(`/api/admin/users/${svcId}/app-passwords`, await elevated('admin'), { applicationId: appId, name: 'NAS' });
    expect(res.statusCode).toBe(201);
    expect(res.json().bindDn).toBe('uid=svc-nas,ou=services,dc=acme,dc=syntra');
  });

  it('asks for a step-up once the elevation is older than ten minutes', async () => {
    const cookie = await elevated('admin');
    await db((tx) => tx.session.updateMany({ where: { scope: 'admin' }, data: { createdAt: new Date(Date.now() - 11 * 60_000) } }));
    const res = await post(`/api/admin/users/${svcId}/app-passwords`, cookie, { applicationId: appId, name: 'NAS' });
    expect(res.statusCode).toBe(403);
    expect(res.json().type).toMatch(/step-up-required$/);
  });
});

describe('console: GET /api/admin/applications/:id/ldap/activity', () => {
  const get = (cookie: string, id = appId) =>
    ctx.app.inject({ method: 'GET', url: `/api/admin/applications/${id}/ldap/activity`, headers: { host: ctx.host, cookie: `syntra_session=${cookie}` } });
  const bind = (login: string, password: string, sourceIp = '192.0.2.10') =>
    authorize(ctx.tenantId, { kind: 'ldap_bind', login, password, applicationId: appId, accountKind: 'person', sourceIp });

  it('lists recent binds newest first and the logins blocked now', async () => {
    const cookie = cookieOf(await signIn('jane'));
    await db((tx) => tx.session.updateMany({ data: { satisfiedFactor: 'totp' } }));
    const made = await post('/api/portal/app-passwords', cookie, { applicationId: appId, name: 'NAS' });
    for (let i = 0; i < LDAP_THROTTLE.loginThreshold; i += 1) await bind('john', 'wrong', '192.0.2.20');
    expect(await bind('jane', made.json().password)).toMatchObject({ status: 'allow' });

    const res = await get(await elevated('admin'));
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.recentBinds).toHaveLength(LDAP_THROTTLE.loginThreshold + 1);
    expect(body.recentBinds[0]).toMatchObject({
      login: 'jane',
      accountKind: 'person',
      sourceIp: '192.0.2.10',
      outcome: 'success',
      reason: null,
      credential: 'app_password',
    });
    expect(body.recentBinds[1]).toMatchObject({ login: 'john', sourceIp: '192.0.2.20', outcome: 'failure', reason: 'invalid_credentials' });
    expect(body.blocked).toHaveLength(1);
    expect(body.blocked[0]).toMatchObject({ scope: 'login', login: 'john', address: null });
    expect(Date.parse(body.blocked[0].blockedUntil)).toBeGreaterThan(Date.now());
  });

  it(`returns at most ${LDAP_RECENT_BINDS} binds, and none of another application`, async () => {
    const other = await db((tx) => createApplication(tx, { name: 'Wiki', slug: 'wiki', type: 'ldap' }));
    for (let i = 0; i < LDAP_RECENT_BINDS + 1; i += 1) await bind(`guess${i}`, 'wrong', `192.0.2.${i + 1}`);
    const cookie = await elevated('admin');
    expect((await get(cookie)).json().recentBinds).toHaveLength(LDAP_RECENT_BINDS);
    expect((await get(cookie, other.id)).json()).toEqual({ recentBinds: [], blocked: [] });
  });

  it('needs audit.read', async () => {
    await db(async (tx) => {
      const reader = await createUser(tx, { login: 'reader', email: 'reader@acme.test', displayName: 'Rae' });
      await setPasswordHash(tx, reader.id, PASSWORD_HASH);
      await assignRole(tx, reader.id, (await createRole(tx, 'Access reader', [PERMISSIONS.ACCESS_READ])).id);
    });
    const res = await get(await elevated('reader'));
    expect(res.statusCode).toBe(403);
  });

  it('answers 404 for an unknown application and 409 for one that is not LDAP', async () => {
    const cookie = await elevated('admin');
    expect((await get(cookie, '00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    const saml = await db((tx) => createApplication(tx, { name: 'Wiki', slug: 'wiki', type: 'saml' }));
    expect((await get(cookie, saml.id)).statusCode).toBe(409);
  });
});

describe('guards that apply to every write', () => {
  it('refuses a cross-site POST to the portal app-password route', async () => {
    const cookie = cookieOf(await signIn('jane'));
    await db((tx) => tx.session.updateMany({ data: { satisfiedFactor: 'totp' } }));
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/portal/app-passwords',
      headers: { host: ctx.host, cookie: `syntra_session=${cookie}`, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
      payload: { applicationId: appId, name: 'NAS' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().type).toMatch(/cross-site-request$/);
    expect(await db((tx) => tx.appPassword.count())).toBe(0);
  });

  it('refuses a machine token on the app-password routes', async () => {
    const token = await db(async (tx) => {
      const svc = await createUser(tx, { login: 'svc-owner', email: 'svc-owner@acme.test', displayName: 'Owner token', kind: 'service' });
      await assignRole(tx, svc.id, (await createRole(tx, 'Token owner', OWNER_PERMISSIONS)).id);
      return (await issueApiToken(tx, { userId: svc.id, name: 't', scopes: [], expiresAt: null, createdBy: null })).token;
    });
    for (const [method, url] of [
      ['POST', `/api/admin/users/${svcId}/app-passwords`],
      ['GET', `/api/admin/users/${svcId}/app-passwords`],
      ['POST', '/api/portal/app-passwords'],
    ] as const) {
      const res = await ctx.app.inject({
        method,
        url,
        headers: { host: ctx.host, authorization: `Bearer ${token}` },
        ...(method === 'POST' ? { payload: { applicationId: appId, name: 'NAS' } } : {}),
      });
      expect(res.statusCode, url).toBe(403);
      expect(res.json().type, url).toMatch(/token-not-accepted$/);
    }
    expect(await db((tx) => tx.appPassword.count())).toBe(0);
  });
});

describe('deleting an LDAP application', () => {
  it('deletes its settings and app passwords with it', async () => {
    const cookie = await elevated('admin');
    expect((await post(`/api/admin/users/${svcId}/app-passwords`, cookie, { applicationId: appId, name: 'NAS' })).statusCode).toBe(201);
    const res = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/admin/applications/${appId}`,
      headers: { host: ctx.host, cookie: `syntra_session=${cookie}` },
      payload: { confirm: 'NAS' },
    });
    expect(res.statusCode).toBe(200);
    expect(await db((tx) => tx.appPassword.count())).toBe(0);
    expect(await db((tx) => tx.ldapConfig.count())).toBe(0);
    const event = await db((tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'application.deleted', outcome: 'success' } }));
    expect(event.payload).toMatchObject({ protocol: 'ldap', ldapBaseDn: 'dc=acme,dc=syntra', revoked: { appPasswords: 1 } });
  });
});
