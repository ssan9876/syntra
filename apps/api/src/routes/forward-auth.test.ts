import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  PROXY_IDENTITY_TTL_MS,
  addMember,
  assignApplication,
  assignRole,
  createApplication,
  createGroup,
  createRole,
  createUser,
  hashPassword,
  proxyCookieName,
  proxyStateCookieName,
  setPasswordHash,
  updateApplication,
} from '@syntra/core';
import { buildTestApp } from '../test-support.js';
import { forwardedHostMatches, proxyHeaderValue, proxyReturnPath } from './forward-auth.js';

/**
 * Forward-auth over HTTP: the check a reverse proxy makes, the sign-in that
 * crosses from the application's host to Syntra's and back, and what ends a
 * proxy session.
 *
 * One Fastify app plays both hosts. A request "on the application's host" is
 * one the proxy routed to Syntra, so it arrives with Syntra's Host header and
 * the application's cookies.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let appId: string;
let secret: string;
let janeId: string;
let assignmentId: string;
let prefix: string;

const EXTERNAL = 'https://wiki.example.test';
const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const db = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant(ctx.tenantId, fn);

type Res = Awaited<ReturnType<typeof ctx.app.inject>>;
const cookieOf = (res: Res, name: string) => res.cookies.find((c) => c.name === name);

async function signIn(login: string): Promise<string> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login, password: PASSWORD },
  });
  return cookieOf(res, 'syntra_session')!.value;
}

async function elevated(login: string): Promise<string> {
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${await signIn(login)}` },
    payload: { password: PASSWORD },
  });
  return cookieOf(up, 'syntra_session')!.value;
}

const get = (url: string, headers: Record<string, string> = {}) =>
  ctx.app.inject({ method: 'GET', url, headers: { host: ctx.host, ...headers } });

/** The proxy's check, as nginx, Traefik or Caddy would send it. */
const verify = (options: { cookie?: string; headers?: Record<string, string>; redirect?: boolean; app?: string } = {}) =>
  get(`/api/forward-auth/${ctx.tenantId}/${options.app ?? appId}/verify${options.redirect ? '/redirect' : ''}`, {
    'x-syntra-proxy-secret': secret,
    'x-forwarded-host': 'wiki.example.test',
    'x-forwarded-uri': '/page?a=1&b=2',
    ...(options.cookie ? { cookie: options.cookie } : {}),
    ...options.headers,
  });

/** A whole sign-in for a Syntra session. Returns the application-host cookie header. */
async function signInToApplication(session: string, rd = '/page?a=1&b=2'): Promise<{ cookie: string; landed: string }> {
  const start = await get(`${prefix}/start?rd=${encodeURIComponent(rd)}`);
  expect(start.statusCode).toBe(302);
  const state = cookieOf(start, proxyStateCookieName(appId))!;
  const authorizeUrl = new URL(start.headers.location as string);

  const authorized = await get(`${authorizeUrl.pathname}${authorizeUrl.search}`, { cookie: `syntra_session=${session}` });
  expect(authorized.statusCode).toBe(302);
  const callbackUrl = new URL(authorized.headers.location as string);
  expect(callbackUrl.origin).toBe(EXTERNAL);

  const callback = await get(`${callbackUrl.pathname}${callbackUrl.search}`, { cookie: `${state.name}=${state.value}` });
  expect(callback.statusCode).toBe(302);
  const issued = cookieOf(callback, proxyCookieName(appId, EXTERNAL))!;
  return { cookie: `${issued.name}=${issued.value}`, landed: callback.headers.location as string };
}

async function putConfig(id: string, payload: object, cookie?: string) {
  return ctx.app.inject({
    method: 'PUT',
    url: `/api/admin/applications/${id}/proxy`,
    headers: { host: ctx.host, cookie: `syntra_session=${cookie ?? (await elevated('admin'))}` },
    payload,
  });
}

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await db(async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    await assignRole(tx, admin.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);
    const jane = await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Zoë Doe' });
    janeId = jane.id;
    await setPasswordHash(tx, jane.id, PASSWORD_HASH);
    const bob = await createUser(tx, { login: 'bob', email: 'bob@acme.test', displayName: 'Bob' });
    await setPasswordHash(tx, bob.id, PASSWORD_HASH);
    for (const name of ['wiki-editors', 'Staff, all']) {
      await addMember(tx, (await createGroup(tx, name)).id, jane.id);
    }
    appId = (await createApplication(tx, { name: 'Wiki', slug: 'wiki', type: 'proxy' })).id;
    assignmentId = (await assignApplication(tx, appId, { type: 'user', id: jane.id })).id;
  });
  prefix = `/api/forward-auth/${ctx.tenantId}/${appId}`;
  const put = await putConfig(appId, { externalUrl: `${EXTERNAL}/` });
  expect(put.statusCode).toBe(200);
  secret = put.json().secret;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('PUT /api/admin/applications/:id/proxy', () => {
  it('returns the proxy secret on the first save only, and points the tile at the application', async () => {
    expect(secret).toMatch(/^sps_[A-Za-z0-9_-]{43}$/);
    const admin = await elevated('admin');

    const read = await get(`/api/admin/applications/${appId}/proxy`, { cookie: `syntra_session=${admin}` });
    expect(read.json()).toMatchObject({
      externalUrl: EXTERNAL,
      userHeader: 'Remote-User',
      groupsHeader: 'Remote-Groups',
      sessionMinutes: 60,
      verifyUrl: `http://${ctx.host}${prefix}/verify`,
      verifyRedirectUrl: `http://${ctx.host}${prefix}/verify/redirect`,
      signOutUrl: `${EXTERNAL}${prefix}/sign-out`,
    });
    expect(read.json().secret).toBeUndefined();

    const again = await putConfig(appId, { externalUrl: EXTERNAL, userHeader: 'X-User' }, admin);
    expect(again.json().secret).toBeUndefined();
    expect(again.json().userHeader).toBe('X-User');

    const stored = await db((tx) => tx.proxyConfig.findFirstOrThrow());
    expect(stored.secretHash).not.toContain(secret);
    expect((await db((tx) => tx.application.findUniqueOrThrow({ where: { id: appId } }))).launchUrl).toBe(`${EXTERNAL}/`);
    const event = await db((tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'access.proxy_configured' } }));
    expect(JSON.stringify(event.payload)).not.toContain(secret);
  });

  it('a rotated secret replaces the old one', async () => {
    const rotated = await putConfig(appId, { externalUrl: EXTERNAL, rotateSecret: true });
    expect(rotated.json().secret).toMatch(/^sps_/);
    expect(rotated.json().secret).not.toBe(secret);
    expect((await verify()).statusCode).toBe(403);
    secret = rotated.json().secret;
    expect((await verify()).statusCode).toBe(401);
  });

  it.each([
    [{ externalUrl: 'https://wiki.example.test/app' }, 'externalUrl'],
    [{ externalUrl: 'ftp://wiki.example.test' }, 'externalUrl'],
    [{ externalUrl: 'https://user@wiki.example.test' }, 'externalUrl'],
    [{ externalUrl: 'http://acme.syntra.test' }, 'externalUrl'],
    [{ externalUrl: EXTERNAL, userHeader: 'Cookie' }, 'userHeader'],
    [{ externalUrl: EXTERNAL, emailHeader: 'X-Forwarded-Email' }, 'emailHeader'],
    [{ externalUrl: EXTERNAL, nameHeader: 'Bad Header' }, 'nameHeader'],
    [{ externalUrl: EXTERNAL, groupsHeader: 'remote-user' }, 'groupsHeader'],
  ])('refuses %j', async (payload, path) => {
    const res = await putConfig(appId, payload);
    expect(res.statusCode).toBe(422);
    expect(res.json().errors[0].path).toBe(path);
    expect((await db((tx) => tx.proxyConfig.findFirstOrThrow())).externalUrl).toBe(EXTERNAL);
  });

  it('refuses an application of another type', async () => {
    const other = await db((tx) => createApplication(tx, { name: 'Link', slug: 'link', launchUrl: 'https://x.test/' }));
    const res = await putConfig(other.id, { externalUrl: 'https://x.test' });
    expect(res.statusCode).toBe(409);
  });
});

describe('GET /api/forward-auth/:id/verify', () => {
  it('answers only a caller with the proxy secret', async () => {
    expect((await verify({ headers: { 'x-syntra-proxy-secret': '' } })).statusCode).toBe(403);
    expect((await verify({ headers: { 'x-syntra-proxy-secret': 'sps_wrong' } })).statusCode).toBe(403);
  });

  it('refuses a forwarded host that is not the external URL host', async () => {
    for (const host of ['other.example.test', 'wiki.example.test, evil.test', 'wiki.example.test:8443', '']) {
      expect((await verify({ headers: { 'x-forwarded-host': host } })).statusCode, host).toBe(403);
    }
    expect((await verify({ headers: { 'x-forwarded-host': 'WIKI.example.test:443' } })).statusCode).toBe(401);
  });

  it('not signed in: 401 with the sign-in address, which returns to the forwarded URI', async () => {
    const res = await verify();
    expect(res.statusCode).toBe(401);
    expect(res.headers.location).toBe(`${EXTERNAL}${prefix}/start?rd=${encodeURIComponent('/page?a=1&b=2')}`);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('redirect mode: 302 for a page navigation, 401 for a script', async () => {
    const page = await verify({ redirect: true, headers: { accept: 'text/html,*/*', 'x-forwarded-method': 'GET' } });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toContain(`${EXTERNAL}${prefix}/start?rd=`);

    const script = await verify({ redirect: true, headers: { accept: 'application/json' } });
    expect(script.statusCode).toBe(401);
    const post = await verify({ redirect: true, headers: { accept: 'text/html', 'x-forwarded-method': 'POST' } });
    expect(post.statusCode).toBe(401);
    const fetched = await verify({ redirect: true, headers: { accept: 'text/html', 'sec-fetch-mode': 'cors' } });
    expect(fetched.statusCode).toBe(401);
  });

  it('never builds a sign-in address that leaves the application', async () => {
    for (const uri of ['//evil.test/x', 'https://evil.test/', '/\\evil.test', '/\t/evil.test', '/.//evil.test', '/a/..//evil.test', `${prefix}/sign-out`]) {
      const res = await verify({ headers: { 'x-forwarded-uri': uri } });
      expect(res.headers.location, uri).toBe(`${EXTERNAL}${prefix}/start?rd=%2F`);
    }
  });

  it('is 404 for an unknown, inactive or non-Proxy application', async () => {
    expect((await verify({ app: '6a2f0f0e-0000-4000-8000-000000000000' })).statusCode).toBe(404);
    expect((await verify({ app: 'not-an-id' })).statusCode).toBe(404);
    await db((tx) => updateApplication(tx, appId, { status: 'inactive' }));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + PROXY_IDENTITY_TTL_MS + 1000);
    expect((await verify()).statusCode).toBe(404);
  });

  it('takes the tenant from the path, on any hostname', async () => {
    const headers = { 'x-syntra-proxy-secret': secret, 'x-forwarded-host': 'wiki.example.test' };
    for (const host of ['syntra-web', '10.0.0.5:3000', 'wiki.example.test']) {
      const res = await ctx.app.inject({ method: 'GET', url: `${prefix}/verify`, headers: { host, ...headers } });
      expect(res.statusCode, host).toBe(401);
    }
    const start = await ctx.app.inject({ method: 'GET', url: `${prefix}/start`, headers: { host: 'wiki.example.test' } });
    expect(start.statusCode).toBe(302);
    expect(new URL(start.headers.location as string).origin).toBe(`http://${ctx.host}`);
  });

  it('is 404 under another tenant, an unknown tenant, or a tenant that is not in the path', async () => {
    const other = await prisma.tenant.create({ data: { name: 'Other', slug: 'other' } });
    const headers = { host: ctx.host, 'x-syntra-proxy-secret': secret, 'x-forwarded-host': 'wiki.example.test' };
    for (const tenant of [other.id, '6a2f0f0e-0000-4000-8000-000000000000', 'acme']) {
      const res = await ctx.app.inject({ method: 'GET', url: `/api/forward-auth/${tenant}/${appId}/verify`, headers });
      expect(res.statusCode, tenant).toBe(404);
    }
  });
});

describe('sign-in through the proxy', () => {
  it('signs an assigned person in and tells the application who they are', async () => {
    const session = await signIn('jane');
    const { cookie, landed } = await signInToApplication(session);
    expect(landed).toBe('/page?a=1&b=2');

    const res = await verify({ cookie });
    expect(res.statusCode).toBe(200);
    expect(res.headers['remote-user']).toBe('jane');
    expect(res.headers['remote-email']).toBe('jane@acme.test');
    expect(Buffer.from(res.headers['remote-name'] as string, 'latin1').toString('utf8')).toBe('Zoë Doe');
    expect(res.headers['remote-groups']).toBe('Staff  all,wiki-editors');
    expect(res.body).toBe('');

    const launch = await db((tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'application.launch' } }));
    expect(launch).toMatchObject({ actorUserId: janeId, targetId: appId, outcome: 'success' });
    expect(launch.payload).toMatchObject({ slug: 'wiki', type: 'proxy', flow: 'forward-auth' });
  });

  it('sets the cookie for the application host: HttpOnly, Secure, and for an hour', async () => {
    const start = await get(`${prefix}/start?rd=%2F`);
    const state = cookieOf(start, proxyStateCookieName(appId))!;
    expect(state).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: prefix });
    const authorizeUrl = new URL(start.headers.location as string);
    expect(authorizeUrl.origin).toBe(`http://${ctx.host}`);
    // The cookie's value never travels: only its digest.
    expect(authorizeUrl.searchParams.get('state')).not.toBe(state.value);

    const authorized = await get(`${authorizeUrl.pathname}${authorizeUrl.search}`, {
      cookie: `syntra_session=${await signIn('jane')}`,
    });
    const callbackUrl = new URL(authorized.headers.location as string);
    const callback = await get(`${callbackUrl.pathname}${callbackUrl.search}`, { cookie: `${state.name}=${state.value}` });
    const issued = cookieOf(callback, proxyCookieName(appId, EXTERNAL))!;
    expect(issued).toMatchObject({ httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: 3600 });
    expect(issued.domain).toBeUndefined();
    // A sibling host cannot plant a cookie under this name.
    expect(issued.name).toMatch(/^__Host-syntra_proxy_/);
    expect(cookieOf(callback, state.name)!.value).toBe('');
  });

  it('sends a browser with no Syntra session to sign in, and back to the same step', async () => {
    const start = await get(`${prefix}/start?rd=%2Fpage`);
    const authorizeUrl = new URL(start.headers.location as string);
    const res = await get(`${authorizeUrl.pathname}${authorizeUrl.search}`);
    expect(res.statusCode).toBe(302);
    const login = new URL(res.headers.location as string, 'http://x.invalid');
    expect(login.pathname).toBe('/login');
    expect(login.searchParams.get('next')).toBe(`${authorizeUrl.pathname}${authorizeUrl.search}`);
  });

  it('refuses a person who is not assigned, and audits no launch', async () => {
    const start = await get(`${prefix}/start`);
    const authorizeUrl = new URL(start.headers.location as string);
    const res = await get(`${authorizeUrl.pathname}${authorizeUrl.search}`, {
      cookie: `syntra_session=${await signIn('bob')}`,
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers.location).toBeUndefined();
    expect(await db((tx) => tx.auditEvent.count({ where: { action: 'application.launch' } }))).toBe(0);
  });

  it('a code is refused without the state cookie of the browser that started', async () => {
    const start = await get(`${prefix}/start`);
    const authorizeUrl = new URL(start.headers.location as string);
    const authorized = await get(`${authorizeUrl.pathname}${authorizeUrl.search}`, {
      cookie: `syntra_session=${await signIn('jane')}`,
    });
    const callbackUrl = new URL(authorized.headers.location as string);
    const path = `${callbackUrl.pathname}${callbackUrl.search}`;

    const bare = await get(path);
    expect(bare.statusCode).toBe(400);
    expect(cookieOf(bare, proxyCookieName(appId, EXTERNAL))).toBeUndefined();

    const other = cookieOf(await get(`${prefix}/start`), proxyStateCookieName(appId))!;
    const swapped = await get(path, { cookie: `${other.name}=${other.value}` });
    expect(swapped.statusCode).toBe(400);
    expect(cookieOf(swapped, proxyCookieName(appId, EXTERNAL))).toBeUndefined();

    expect((await get(`${prefix}/callback?code=v1.e30.AAAA`)).statusCode).toBe(400);
  });

  it('a code is refused after a minute', async () => {
    const start = await get(`${prefix}/start`);
    const state = cookieOf(start, proxyStateCookieName(appId))!;
    const authorizeUrl = new URL(start.headers.location as string);
    const authorized = await get(`${authorizeUrl.pathname}${authorizeUrl.search}`, {
      cookie: `syntra_session=${await signIn('jane')}`,
    });
    const callbackUrl = new URL(authorized.headers.location as string);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    const late = await get(`${callbackUrl.pathname}${callbackUrl.search}`, { cookie: `${state.name}=${state.value}` });
    expect(late.statusCode).toBe(400);
  });

  it('returns only to a path on the application host', async () => {
    const session = await signIn('jane');
    for (const rd of ['https://evil.test/', '//evil.test', '/\\evil.test', 'evil.test', '/.//evil.test', '/%2e%2e//evil.test']) {
      const { landed } = await signInToApplication(session, rd);
      expect(landed, rd).toBe('/');
    }
  });

  it('refuses authorize on a host that is not the organization own', async () => {
    const start = await get(`${prefix}/start`);
    const authorizeUrl = new URL(start.headers.location as string);
    const res = await ctx.app.inject({
      method: 'GET',
      url: `${authorizeUrl.pathname}${authorizeUrl.search}`,
      headers: { host: 'acme.attacker.test' },
    });
    expect(res.statusCode).toBe(421);
  });

  it('a cookie for one application is not accepted for another', async () => {
    const other = await db((tx) => createApplication(tx, { name: 'Git', slug: 'git', type: 'proxy' }));
    await db((tx) => assignApplication(tx, other.id, { type: 'user', id: janeId }));
    const put = await putConfig(other.id, { externalUrl: 'https://git.example.test' });
    const { cookie } = await signInToApplication(await signIn('jane'));
    const value = cookie.split('=')[1]!;

    const res = await get(`/api/forward-auth/${ctx.tenantId}/${other.id}/verify`, {
      'x-syntra-proxy-secret': put.json().secret,
      'x-forwarded-host': 'git.example.test',
      cookie: `${proxyCookieName(other.id, 'https://git.example.test')}=${value}`,
    });
    expect(res.statusCode).toBe(401);
  });

  it('a tampered cookie is not signed in', async () => {
    const { cookie } = await signInToApplication(await signIn('jane'));
    const [name, value] = cookie.split('=') as [string, string];
    const [version, body, signature] = value.split('.') as [string, string, string];
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), e: 4102444800 }),
    ).toString('base64url');
    expect((await verify({ cookie: `${name}=${version}.${forged}.${signature}` })).statusCode).toBe(401);
    expect((await verify({ cookie: `${name}=garbage` })).statusCode).toBe(401);
  });
});

describe('what ends a proxy session', () => {
  const afterTtl = () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + PROXY_IDENTITY_TTL_MS + 1000);
  };

  it('signing out of Syntra, within the cache time', async () => {
    const session = await signIn('jane');
    const { cookie } = await signInToApplication(session);
    expect((await verify({ cookie })).statusCode).toBe(200);

    const out = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { host: ctx.host, cookie: `syntra_session=${session}` },
    });
    expect(out.statusCode).toBe(200);

    afterTtl();
    const res = await verify({ cookie });
    expect(res.statusCode).toBe(401);
    expect(res.headers['remote-user']).toBeUndefined();
  });

  it('a revoked session', async () => {
    const { cookie } = await signInToApplication(await signIn('jane'));
    await db((tx) => tx.session.updateMany({ where: { userId: janeId }, data: { revokedAt: new Date() } }));
    afterTtl();
    expect((await verify({ cookie })).statusCode).toBe(401);
  });

  it('removing the assignment: 403', async () => {
    const { cookie } = await signInToApplication(await signIn('jane'));
    expect((await verify({ cookie })).statusCode).toBe(200);
    await db((tx) => tx.appAssignment.delete({ where: { id: assignmentId } }));
    afterTtl();
    const res = await verify({ cookie });
    expect(res.statusCode).toBe(403);
    expect(res.headers['remote-user']).toBeUndefined();
  });

  it('the session length: the cookie is refused once it is over', async () => {
    const { cookie } = await signInToApplication(await signIn('jane'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 59 * 60_000);
    // The Syntra session would be idle by now if proxy requests did not count.
    await db((tx) => tx.session.updateMany({ where: { userId: janeId }, data: { lastSeenAt: new Date() } }));
    expect((await verify({ cookie })).statusCode).toBe(200);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect((await verify({ cookie })).statusCode).toBe(401);
  });

  it('a request through the proxy counts as activity on the Syntra session', async () => {
    const { cookie } = await signInToApplication(await signIn('jane'));
    const old = new Date(Date.now() - 10 * 60_000);
    await db((tx) => tx.session.updateMany({ where: { userId: janeId }, data: { lastSeenAt: old } }));
    expect((await verify({ cookie })).statusCode).toBe(200);
    const row = await db((tx) => tx.session.findFirstOrThrow({ where: { userId: janeId } }));
    expect(row.lastSeenAt.getTime()).toBeGreaterThan(old.getTime());
  });

  it('sign-out on the application host clears its cookie', async () => {
    const res = await get(`${prefix}/sign-out`);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`http://${ctx.host}/`);
    expect(cookieOf(res, proxyCookieName(appId, EXTERNAL))!.value).toBe('');
  });
});

describe('helpers', () => {
  it('forwardedHostMatches compares host and port', () => {
    expect(forwardedHostMatches('wiki.example.test', EXTERNAL)).toBe(true);
    expect(forwardedHostMatches('wiki.example.test:443', EXTERNAL)).toBe(true);
    expect(forwardedHostMatches('wiki.example.test:80', EXTERNAL)).toBe(false);
    expect(forwardedHostMatches('wiki.example.test@evil.test', EXTERNAL)).toBe(false);
    expect(forwardedHostMatches('wiki.example.test/x', EXTERNAL)).toBe(false);
    expect(forwardedHostMatches(undefined, EXTERNAL)).toBe(false);
    expect(forwardedHostMatches('app.test:8443', 'http://app.test:8443')).toBe(true);
  });

  it('proxyReturnPath keeps a path and nothing else', () => {
    const id = '/api/forward-auth/t/a';
    expect(proxyReturnPath('/a/b?c=d#e', id)).toBe('/a/b?c=d#e');
    expect(proxyReturnPath(`/${'x'.repeat(3000)}`, id)).toBe('/');
    expect(proxyReturnPath(`${id}/callback?code=x`, id)).toBe('/');
    expect(proxyReturnPath(undefined, id)).toBe('/');
    // Dot segments resolve to `//evil.test`, which a browser reads as a host.
    expect(proxyReturnPath('/.//evil.test', id)).toBe('/');
    expect(proxyReturnPath('/x/../..//evil.test', id)).toBe('/');
  });

  it('proxyHeaderValue drops control characters', () => {
    expect(proxyHeaderValue('jane\r\nX-Admin: 1')).toBe('jane  X-Admin: 1');
  });
});
