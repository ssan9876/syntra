import { beforeEach, describe, expect, it } from 'vitest';
import { decodeJwt } from 'jose';
import { prisma, withTenant } from '@syntra/db';
import {
  addRule,
  assignApplication,
  createApplication,
  createUser,
  enqueueLogoutDeliveries,
  hashPassword,
  revokeArtifactsForUser,
  setPasswordHash,
  upsertOidcClient,
} from '@syntra/core';
import { DEVICE_CODE_GRANT } from '@syntra/protocols';
import { buildTestApp, TEST_HOST } from '../test-support.js';

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let userId: string;
let applicationId: string;
let cliSecret: string;
let crmSecret: string;
let cookie: string;

const CLIENT_DEFAULTS = {
  postLogoutRedirectUris: [] as string[],
  requirePkce: true,
  clientCredentialsEnabled: false,
  tokenEndpointAuthMethod: 'client_secret_basic',
  idTokenSignedResponseAlg: 'RS256',
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 1209600,
};

async function signIn(login: string): Promise<string> {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: TEST_HOST },
    payload: { login, password: PASSWORD },
  });
  return res.cookies.find((c) => c.name === 'syntra_session')!.value;
}

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await prisma.tenant.update({
    where: { id: ctx.tenantId },
    data: { primaryDomain: TEST_HOST },
  });

  ({ userId, applicationId, cliSecret, crmSecret } = await withTenant(
    ctx.tenantId,
    async (tx) => {
      const user = await createUser(tx, {
        login: 'jdoe',
        email: 'j@acme.test',
        displayName: 'J Doe',
      });
      await setPasswordHash(tx, user.id, PASSWORD_HASH);
      // Signed in, and assigned nothing.
      const outsider = await createUser(tx, {
        login: 'mallory',
        email: 'm@acme.test',
        displayName: 'Mallory',
      });
      await setPasswordHash(tx, outsider.id, PASSWORD_HASH);

      // A command-line tool: the device grant and nothing else to sign in by.
      const cli = await createApplication(tx, { name: 'Deploy CLI', slug: 'cli', type: 'oidc' });
      await assignApplication(tx, cli.id, { type: 'user', id: user.id });
      const { clientSecret: cliClientSecret } = await upsertOidcClient(tx, cli.id, {
        ...CLIENT_DEFAULTS,
        clientId: 'cli',
        redirectUris: [],
        grantTypes: ['refresh_token'],
        deviceGrantEnabled: true,
        scopes: ['openid', 'email', 'offline_access'],
      });

      // An ordinary web application, which never had the switch turned on.
      const crm = await createApplication(tx, { name: 'CRM', slug: 'crm', type: 'oidc' });
      await assignApplication(tx, crm.id, { type: 'user', id: user.id });
      const { clientSecret: crmClientSecret } = await upsertOidcClient(tx, crm.id, {
        ...CLIENT_DEFAULTS,
        clientId: 'crm',
        redirectUris: ['https://crm.acme.test/cb'],
        grantTypes: ['authorization_code', 'refresh_token'],
        scopes: ['openid', 'email'],
      });

      return {
        userId: user.id,
        applicationId: cli.id,
        cliSecret: cliClientSecret!,
        crmSecret: crmClientSecret!,
      };
    },
  ));

  cookie = await signIn('jdoe');
});

const basic = (clientId: string, secret: string) =>
  `Basic ${Buffer.from(`${clientId}:${secret}`, 'utf8').toString('base64')}`;

const form = (
  url: string,
  fields: Record<string, string>,
  authorization: string | null = basic('cli', cliSecret),
) =>
  ctx.app.inject({
    method: 'POST',
    url,
    headers: {
      host: TEST_HOST,
      'content-type': 'application/x-www-form-urlencoded',
      ...(authorization === null ? {} : { authorization }),
    },
    payload: new URLSearchParams(fields).toString(),
  });

interface Started {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
}

/** What the device does first. */
async function start(scope = 'openid email offline_access'): Promise<Started> {
  const res = await form('/oidc/device/auth', { scope });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

/**
 * Lets the next poll through as though the interval had passed.
 *
 * The pace is counted in the shared rate-limit table; the tests that are not
 * about `slow_down` cannot wait five real seconds between two requests.
 */
const waitOutInterval = () =>
  prisma.$executeRaw`DELETE FROM "RateLimitBucket" WHERE "key" LIKE '%device-code|%'`;

/** What the device does while it waits. */
async function poll(deviceCode: string, authorization: string | null = basic('cli', cliSecret)) {
  await waitOutInterval();
  return form(
    '/oidc/token',
    { grant_type: DEVICE_CODE_GRANT, device_code: deviceCode },
    authorization,
  );
}

/** What the person's browser does at the verification page. */
const page = (
  action: 'lookup' | 'approve' | 'deny',
  userCode: string,
  session: string | null = cookie,
) =>
  ctx.app.inject({
    method: 'POST',
    url: `/api/portal/device/${action}`,
    headers: {
      host: TEST_HOST,
      ...(session === null ? {} : { cookie: `syntra_session=${session}` }),
    },
    payload: { userCode },
  });

/**
 * Through `withTenant`: outside it row-level security shows no rows at all,
 * and a count of zero would hold whatever happened.
 */
const deviceCodeCount = () =>
  withTenant(ctx.tenantId, (tx) => tx.oidcArtifact.count({ where: { model: 'DeviceCode' } }));

const auditActions = async (action: string) =>
  withTenant(ctx.tenantId, (tx) => tx.auditEvent.findMany({ where: { action } }));

describe('the device authorization grant', () => {
  it('signs a device in: start, pending, approve, token', async () => {
    const started = await start();
    // 20^8 codes, in the alphabet with no vowels and no digits.
    expect(started.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(started.device_code.length).toBeGreaterThanOrEqual(43);
    expect(started.verification_uri).toBe(`http://${TEST_HOST}/oidc/device`);
    expect(started.verification_uri_complete).toBe(
      `http://${TEST_HOST}/oidc/device?user_code=${started.user_code}`,
    );
    expect(started.expires_in).toBe(600);
    expect(started.interval).toBe(5);

    const pending = await poll(started.device_code);
    expect(pending.statusCode).toBe(400);
    expect(pending.json().error).toBe('authorization_pending');

    // Typed the way people type: lower case, a space for the dash.
    const typed = started.user_code.toLowerCase().replace('-', ' ');
    const lookup = await page('lookup', typed);
    expect(lookup.statusCode, lookup.body).toBe(200);
    expect(lookup.json()).toMatchObject({
      status: 'confirm',
      userCode: started.user_code,
      application: { id: applicationId, name: 'Deploy CLI' },
    });

    // Looking a code up approves nothing.
    expect((await poll(started.device_code)).json().error).toBe('authorization_pending');

    const approve = await page('approve', started.user_code);
    expect(approve.statusCode, approve.body).toBe(200);
    expect(approve.json()).toEqual({
      status: 'approved',
      application: { id: applicationId, name: 'Deploy CLI' },
    });

    const token = await poll(started.device_code);
    expect(token.statusCode, token.body).toBe(200);
    const tokens = token.json();
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.token_type).toBe('Bearer');
    const claims = decodeJwt(tokens.id_token);
    expect(claims.sub).toBe(userId);
    expect(claims.aud).toBe('cli');
    expect(claims.iss).toBe(`http://${TEST_HOST}/oidc`);

    const approved = await auditActions('oidc.device_approved');
    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({
      actorUserId: userId,
      targetType: 'Application',
      targetId: applicationId,
      outcome: 'success',
    });
    expect(approved[0]!.payload).toMatchObject({ clientId: 'cli' });

    // The decision the approval recorded was spent by that exchange.
    const decisions = await withTenant(ctx.tenantId, (tx) =>
      tx.authorizationDecision.findMany({ where: { clientId: 'cli' } }),
    );
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.userId).toBe(userId);
    expect(decisions[0]!.consumedAt).not.toBeNull();
    // It lived as long as the device code, not an authorization code's two
    // minutes.
    expect(decisions[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000);
  });

  it('issues a refresh token that works, as the code flow does', async () => {
    const started = await start('openid offline_access');
    await page('approve', started.user_code);
    const tokens = (await poll(started.device_code)).json();
    expect(tokens.refresh_token).toBeTruthy();

    const refreshed = await form('/oidc/token', {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect(refreshed.json().access_token).toBeTruthy();
    // Rotated on use, like every other refresh token here.
    expect(refreshed.json().refresh_token).not.toBe(tokens.refresh_token);
  });

  it('is told about a logout over the back channel, and loses its tokens with the person', async () => {
    await withTenant(ctx.tenantId, (tx) =>
      tx.oidcClient.updateMany({
        where: { clientId: 'cli' },
        data: { backchannelLogoutUri: 'https://cli.acme.test/logout' },
      }),
    );
    const started = await start('openid offline_access');
    await page('approve', started.user_code);
    const tokens = (await poll(started.device_code)).json();
    expect(tokens.refresh_token).toBeTruthy();

    // What every session-ending path calls. A client the person holds tokens
    // with, however they were issued, is queued a logout token.
    const queued = await withTenant(ctx.tenantId, (tx) =>
      enqueueLogoutDeliveries(tx, ctx.tenantId, { userId, sessionId: null }),
    );
    expect(queued).toBe(1);

    // And what a password reset or a deactivation calls.
    await withTenant(ctx.tenantId, (tx) => revokeArtifactsForUser(tx, userId));
    const refreshed = await form('/oidc/token', {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
    });
    expect(refreshed.statusCode).toBe(400);
    expect(refreshed.json().error).toBe('invalid_grant');
  });

  it('issues no refresh token without offline_access', async () => {
    const started = await start('openid');
    await page('approve', started.user_code);
    const tokens = (await poll(started.device_code)).json();
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeUndefined();
  });

  it('is single use: the device code and the user code both', async () => {
    const started = await start();
    await page('approve', started.user_code);

    // Approved: the user code is spent, before the device has even collected.
    for (const action of ['lookup', 'approve', 'deny'] as const) {
      const again = await page(action, started.user_code);
      expect(again.statusCode, action).toBe(409);
      expect(again.json().type, action).toContain('device-code-used');
    }

    const first = await poll(started.device_code);
    expect(first.statusCode).toBe(200);

    // A second presentation is a replay. oidc-provider refuses it and revokes
    // everything the first one was issued, which is the device code as well.
    const replay = await poll(started.device_code);
    expect(replay.statusCode).toBe(400);
    expect(replay.json().error).toBe('invalid_grant');
    expect(await deviceCodeCount()).toBe(0);
    const introspection = await form('/oidc/token/introspection', {
      token: first.json().access_token,
    });
    expect(introspection.json()).toEqual({ active: false });
  });

  it('tells the device access_denied when the person denies', async () => {
    const started = await start();
    const deny = await page('deny', started.user_code);
    expect(deny.statusCode, deny.body).toBe(200);
    expect(deny.json().status).toBe('denied');

    const res = await poll(started.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('access_denied');

    // A denied code cannot be approved afterwards.
    expect((await page('approve', started.user_code)).statusCode).toBe(409);

    const denied = await auditActions('oidc.device_denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ actorUserId: userId, targetId: applicationId });
    expect(await auditActions('oidc.device_approved')).toHaveLength(0);
  });

  it('answers expired_token once the code has expired, and the page cannot find it', async () => {
    const started = await start();
    const expired = await withTenant(ctx.tenantId, (tx) =>
      tx.oidcArtifact.updateMany({
        where: { model: 'DeviceCode' },
        data: { expiresAt: new Date(Date.now() - 1000) },
      }),
    );
    expect(expired.count).toBe(1);

    const res = await poll(started.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('expired_token');

    for (const action of ['lookup', 'approve', 'deny'] as const) {
      const late = await page(action, started.user_code);
      expect(late.statusCode, action).toBe(404);
      expect(late.json().type, action).toContain('device-code-not-found');
    }
  });

  it('answers slow_down to a device that polls faster than its interval', async () => {
    const started = await start();
    const first = await poll(started.device_code);
    expect(first.json().error).toBe('authorization_pending');

    // Straight away, with no interval waited out.
    const second = await form('/oidc/token', {
      grant_type: DEVICE_CODE_GRANT,
      device_code: started.device_code,
    });
    expect(second.statusCode).toBe(400);
    expect(second.json().error).toBe('slow_down');

    // Another device's code is paced on its own.
    const other = await start();
    const otherPoll = await form('/oidc/token', {
      grant_type: DEVICE_CODE_GRANT,
      device_code: other.device_code,
    });
    expect(otherPoll.json().error).toBe('authorization_pending');
  });

  it('counts polls apart from the rest of the token endpoint', async () => {
    // Fifteen polls from one address: more than the ten a minute everything
    // else at /oidc/token is allowed, and what one waiting device sends.
    const started = await start();
    for (let i = 0; i < 15; i += 1) {
      const res = await poll(started.device_code);
      expect(res.statusCode, `poll ${i + 1}`).toBe(400);
      expect(res.json().error, `poll ${i + 1}`).toBe('authorization_pending');
    }
    // And they spent none of the allowance an authorization code exchange has.
    const exchange = await form('/oidc/token', { grant_type: 'authorization_code', code: 'x' });
    expect(exchange.statusCode).not.toBe(429);
  });
});

describe('a client without the switch', () => {
  it('is refused at the device authorization endpoint', async () => {
    const res = await form('/oidc/device/auth', { scope: 'openid' }, basic('crm', crmSecret));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('unauthorized_client');
    expect(await deviceCodeCount()).toBe(0);
  });

  it('is refused the grant at the token endpoint', async () => {
    const started = await start();
    await page('approve', started.user_code);
    const res = await poll(started.device_code, basic('crm', crmSecret));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('unauthorized_client');
  });

  it('loses a pending sign-in when the switch is turned off', async () => {
    const started = await start();
    await withTenant(ctx.tenantId, (tx) =>
      upsertOidcClient(tx, applicationId, {
        ...CLIENT_DEFAULTS,
        clientId: 'cli',
        redirectUris: [],
        grantTypes: ['refresh_token'],
        deviceGrantEnabled: false,
        scopes: ['openid', 'email', 'offline_access'],
      }),
    );

    expect((await page('approve', started.user_code)).statusCode).toBe(404);
    const res = await poll(started.device_code);
    expect(res.json().error).toBe('unauthorized_client');
    expect((await form('/oidc/device/auth', { scope: 'openid' })).json().error).toBe(
      'unauthorized_client',
    );
  });

  it('is what discovery follows: the endpoint is published only while a client uses it', async () => {
    const discovery = () =>
      ctx.app.inject({
        method: 'GET',
        url: '/oidc/.well-known/openid-configuration',
        headers: { host: TEST_HOST },
      });

    const on = (await discovery()).json();
    expect(on.device_authorization_endpoint).toBe(`http://${TEST_HOST}/oidc/device/auth`);
    expect(on.grant_types_supported).toContain(DEVICE_CODE_GRANT);

    await withTenant(ctx.tenantId, (tx) =>
      tx.oidcClient.updateMany({ data: { deviceGrantEnabled: false } }),
    );
    const off = (await discovery()).json();
    expect(off.device_authorization_endpoint).toBeUndefined();
    expect(off.grant_types_supported).not.toContain(DEVICE_CODE_GRANT);
  });
});

describe('client authentication', () => {
  it('refuses a wrong secret at the device authorization endpoint', async () => {
    const res = await form('/oidc/device/auth', { scope: 'openid' }, basic('cli', 'not-the-secret'));
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_client');
    expect(await deviceCodeCount()).toBe(0);
  });

  it('refuses a confidential client that presents no secret', async () => {
    const res = await form('/oidc/device/auth', { client_id: 'cli', scope: 'openid' }, null);
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_client');
  });

  it('refuses an unknown client', async () => {
    const res = await form('/oidc/device/auth', { client_id: 'nobody', scope: 'openid' }, null);
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_client');
  });

  it('refuses a wrong secret when the device collects its tokens', async () => {
    const started = await start();
    await page('approve', started.user_code);

    const wrong = await poll(started.device_code, basic('cli', 'not-the-secret'));
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe('invalid_client');

    // And the approval is still there for the real client.
    expect((await poll(started.device_code)).statusCode).toBe(200);
  });

  it('does not hand one client another client’s device code', async () => {
    await withTenant(ctx.tenantId, async (tx) => {
      const other = await createApplication(tx, { name: 'TV', slug: 'tv', type: 'oidc' });
      await upsertOidcClient(tx, other.id, {
        ...CLIENT_DEFAULTS,
        clientId: 'tv',
        redirectUris: [],
        grantTypes: [],
        deviceGrantEnabled: true,
        tokenEndpointAuthMethod: 'none',
        scopes: ['openid'],
      });
    });
    const started = await start();
    await page('approve', started.user_code);

    const stolen = await form(
      '/oidc/token',
      { grant_type: DEVICE_CODE_GRANT, device_code: started.device_code, client_id: 'tv' },
      null,
    );
    expect(stolen.statusCode).toBe(400);
    expect(stolen.json().error).toBe('invalid_grant');
  });

  it('serves a public client that has the switch', async () => {
    await withTenant(ctx.tenantId, async (tx) => {
      const tv = await createApplication(tx, { name: 'TV', slug: 'tv', type: 'oidc' });
      await assignApplication(tx, tv.id, { type: 'user', id: userId });
      await upsertOidcClient(tx, tv.id, {
        ...CLIENT_DEFAULTS,
        clientId: 'tv',
        redirectUris: [],
        grantTypes: [],
        deviceGrantEnabled: true,
        tokenEndpointAuthMethod: 'none',
        scopes: ['openid'],
      });
    });

    const res = await form('/oidc/device/auth', { client_id: 'tv', scope: 'openid' }, null);
    expect(res.statusCode, res.body).toBe(200);
    const started: Started = res.json();
    expect((await page('approve', started.user_code)).statusCode).toBe(200);

    await waitOutInterval();
    const token = await form(
      '/oidc/token',
      { grant_type: DEVICE_CODE_GRANT, device_code: started.device_code, client_id: 'tv' },
      null,
    );
    expect(token.statusCode, token.body).toBe(200);
    expect(decodeJwt(token.json().id_token).sub).toBe(userId);
  });
});

describe('who may approve', () => {
  it('needs a session', async () => {
    const started = await start();
    for (const action of ['lookup', 'approve', 'deny'] as const) {
      expect((await page(action, started.user_code, null)).statusCode, action).toBe(401);
    }
    expect((await poll(started.device_code)).json().error).toBe('authorization_pending');
  });

  it('refuses a person the application is not assigned to', async () => {
    const started = await start();
    const mallory = await signIn('mallory');

    for (const action of ['lookup', 'approve'] as const) {
      const res = await page(action, started.user_code, mallory);
      expect(res.statusCode, action).toBe(403);
      expect(res.json().type, action).toContain('not-assigned');
    }

    // Nothing was approved, and the code is still the assigned person's to use.
    expect((await poll(started.device_code)).json().error).toBe('authorization_pending');
    expect(await auditActions('oidc.device_approved')).toHaveLength(0);
    const refused = await auditActions('oidc.device_refused');
    expect(refused).toHaveLength(2);
    expect(refused[0]!.payload).toMatchObject({ clientId: 'cli', reason: 'not-assigned' });

    expect((await page('approve', started.user_code)).statusCode).toBe(200);
    expect((await poll(started.device_code)).statusCode).toBe(200);
  });

  it('refuses when a sign-in policy denies the application', async () => {
    const started = await start();
    await withTenant(ctx.tenantId, (tx) =>
      addRule(tx, { name: 'no cli', outcome: 'deny', applicationIds: [applicationId] }),
    );

    const res = await page('approve', started.user_code);
    expect(res.statusCode).toBe(403);
    expect((await poll(started.device_code)).json().error).toBe('authorization_pending');
    const refused = await auditActions('oidc.device_refused');
    expect(refused[0]!.payload).toMatchObject({ reason: 'policy-deny' });
  });

  it('asks for a second factor first when a rule requires one', async () => {
    const started = await start();
    await withTenant(ctx.tenantId, (tx) =>
      addRule(tx, { name: 'cli needs mfa', outcome: 'require_mfa', applicationIds: [applicationId] }),
    );

    for (const action of ['lookup', 'approve'] as const) {
      const res = await page(action, started.user_code);
      expect(res.statusCode, action).toBe(200);
      // No factor enrolled, so the step is enrolment; either way it is not
      // an approval.
      expect(['challenge', 'enrol'], action).toContain(res.json().status);
      expect(res.json().attemptToken, action).toBeTruthy();
    }
    expect((await poll(started.device_code)).json().error).toBe('authorization_pending');
  });

  it('answers a code nobody was given like one that expired', async () => {
    const res = await page('lookup', 'BCDF-GHJK');
    expect(res.statusCode).toBe(404);
    expect(res.json().type).toContain('device-code-not-found');
    // Not a code at all: the same answer.
    expect((await page('lookup', 'hello')).statusCode).toBe(404);
  });

  it('limits how many codes one person may try', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      statuses.push((await page('lookup', 'BCDF-GHJK')).statusCode);
    }
    expect(statuses.slice(0, 10).every((status) => status === 404)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});

describe('the second control at the token endpoint', () => {
  it('refuses a device code that was approved without an authorize() decision', async () => {
    const started = await start();

    // Approved the way a bug or a future code path might: straight onto the
    // artifact, with a genuine grant, and no decision recorded.
    const { providerFor } = await import('@syntra/protocols');
    const provider = await providerFor(ctx.tenantId, `http://${TEST_HOST}/oidc`, null as never);
    const code = await provider.DeviceCode.find(started.device_code);
    expect(code).toBeTruthy();
    const grant = new provider.Grant({ clientId: 'cli', accountId: userId });
    grant.addOIDCScope('openid');
    await grant.save();
    Object.assign(code!, { accountId: userId, grantId: grant.jti, scope: 'openid' });
    await code!.save();

    const res = await poll(started.device_code);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('invalid_grant');
    const missing = await auditActions('oidc.decision_missing');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.payload).toMatchObject({ clientId: 'cli', grant: 'device_code' });
  });
});

describe('the library’s own device routes', () => {
  it('cannot be reached around Syntra’s', async () => {
    const started = await start();
    const attempts: [method: 'GET' | 'POST', url: string][] = [
      // The device authorization endpoint, in the spellings oidc-provider's
      // router folds and Fastify's does not.
      ['POST', '/oidc/device/auth/'],
      ['POST', '/oidc/Device/Auth'],
      ['POST', '/oidc/DEVICE/AUTH/'],
      ['POST', '/oidc/device%2Fauth'],
      // The library's verification pages.
      ['POST', '/oidc/device'],
      ['POST', '/oidc/device/'],
      ['POST', '/oidc/Device'],
      ['GET', '/oidc/device/'],
      ['GET', '/oidc/Device'],
      ['GET', '/oidc/device/some-interaction-uid'],
      ['GET', '/oidc/Device/some-interaction-uid/'],
    ];
    for (const [method, url] of attempts) {
      const res = await ctx.app.inject({
        method,
        url,
        headers: {
          host: TEST_HOST,
          authorization: basic('cli', cliSecret),
          'content-type': 'application/x-www-form-urlencoded',
        },
        ...(method === 'POST'
          ? {
              payload: new URLSearchParams({
                scope: 'openid',
                user_code: started.user_code,
                confirm: 'yes',
              }).toString(),
            }
          : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
    // One code was minted, by `start()`, and it is still pending.
    expect(await deviceCodeCount()).toBe(1);
    expect((await poll(started.device_code)).json().error).toBe('authorization_pending');
  });

  it('has no variants of the verification routes either', async () => {
    const started = await start();
    for (const url of [
      '/api/portal/device/approve/',
      '/api/portal/Device/Approve',
      '/api/portal/DEVICE/APPROVE/',
      '/api/portal/device%2Fapprove',
    ]) {
      const res = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { host: TEST_HOST, cookie: `syntra_session=${cookie}` },
        payload: { userCode: started.user_code },
      });
      expect(res.statusCode, url).toBe(404);
    }
    expect((await poll(started.device_code)).json().error).toBe('authorization_pending');
  });

  it('sends the verification address to the web application’s page', async () => {
    const get = (url: string) =>
      ctx.app.inject({ method: 'GET', url, headers: { host: TEST_HOST } });

    const bare = await get('/oidc/device');
    expect(bare.statusCode).toBe(302);
    expect(bare.headers.location).toBe('/device');

    const complete = await get('/oidc/device?user_code=BCDF-GHJK');
    expect(complete.statusCode).toBe(302);
    expect(complete.headers.location).toBe('/device?user_code=BCDF-GHJK');

    // Not a code: nothing of it is carried into the redirect.
    const junk = await get('/oidc/device?user_code=%2F%2Fevil.example%2F%3Fx');
    expect(junk.headers.location).toBe('/device');
  });
});
