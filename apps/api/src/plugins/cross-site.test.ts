import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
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

/** Signing out: a write any session may make, and one a forged form would want. */
const logout = (headers: Record<string, string>, withCookie = true) =>
  ctx.app.inject({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { host: TEST_HOST, ...(withCookie ? { cookie } : {}), ...headers },
  });

describe('a write that carries the session cookie', () => {
  it('is refused when the browser says it came from another site', async () => {
    const res = await logout({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ type: expect.stringContaining('cross-site-request') });
  });

  it('is refused from a sibling subdomain', async () => {
    // Another tenant on the same parent domain is same-site, and SameSite=Lax
    // still sends the cookie.
    const res = await logout({ 'sec-fetch-site': 'same-site', origin: 'https://other.syntra.test' });

    expect(res.statusCode).toBe(403);
  });

  it('is refused when Origin names another host, even without Sec-Fetch-Site', async () => {
    expect((await logout({ origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await logout({ origin: 'null' })).statusCode).toBe(403);
  });

  it('passes from the console itself', async () => {
    const res = await logout({ 'sec-fetch-site': 'same-origin', origin: `https://${TEST_HOST}` });

    expect(res.statusCode).not.toBe(403);
  });

  it('passes when the Host carries the default port', async () => {
    const res = await logout({ origin: `https://${TEST_HOST}`, host: `${TEST_HOST}:443` });

    expect(res.statusCode).not.toBe(403);
  });

  it('passes with neither header, as a script sends it', async () => {
    expect((await logout({})).statusCode).not.toBe(403);
  });
});

describe('the guard does not apply', () => {
  it('to a request without the session cookie', async () => {
    const res = await logout({ 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' }, false);

    expect(res.statusCode).not.toBe(403);
  });

  it('to a read', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/api/admin/restore-hold',
      headers: { host: TEST_HOST, cookie, 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' },
    });

    expect(res.statusCode).toBe(200);
  });

  it.each(['/saml/sso', '/saml/wsfed', '/federation/saml/acs', '/oidc/session/end/confirm', '/scim/v2/Users'])(
    'to %s, which receives cross-site posts',
    async (url) => {
      const res = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          host: TEST_HOST,
          cookie,
          'sec-fetch-site': 'cross-site',
          origin: 'https://idp.example',
          'content-type': 'application/x-www-form-urlencoded',
        },
        payload: 'SAMLResponse=x',
      });

      expect(res.json<{ type?: string }>().type ?? '').not.toContain('cross-site-request');
    },
  );
});
