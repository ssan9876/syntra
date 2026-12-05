import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { createApplication, upsertOidcClient } from '@syntra/core';
import { buildTestApp, TEST_HOST } from '../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let boundarySecret: string;

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await prisma.tenant.update({
    where: { id: ctx.tenantId },
    data: { primaryDomain: TEST_HOST },
  });

  // A registered client, so the token-endpoint case below can present real
  // credentials in the body. Without one, oidc-provider answers every token
  // request `no client authentication mechanism provided` whether the body
  // reached it or not, and the case would discriminate nothing.
  boundarySecret = await withTenant(ctx.tenantId, async (tx) => {
    const application = await createApplication(tx, {
      name: 'Boundary',
      slug: 'boundary',
      type: 'oidc',
    });
    const { clientSecret } = await upsertOidcClient(tx, application.id, {
      clientId: 'boundary',
      redirectUris: ['https://boundary.acme.test/cb'],
      postLogoutRedirectUris: [],
      grantTypes: ['authorization_code'],
      scopes: ['openid'],
      requirePkce: true,
      clientCredentialsEnabled: false,
      // `client_secret_post` deliberately: it puts the client id, the client
      // secret and the grant type all in the body, so the case below fails if
      // any of the body fails to reach oidc-provider.
      tokenEndpointAuthMethod: 'client_secret_post',
      idTokenSignedResponseAlg: 'RS256',
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 0,
    });
    return clientSecret!;
  });
});

describe('the body-parsing boundary', () => {
  it('has no urlencoded parser at the root instance', () => {
    // THE ASSERTION THIS FILE EXISTS FOR. `/oidc/*` hands oidc-provider the raw
    // stream, and oidc-provider reads the body itself. A urlencoded parser at
    // the root drains that stream for every OIDC endpoint. Three plugins
    // legitimately parse form bodies — the SAML IdP, the OIDC token endpoint
    // and federation — and each registers its own inside its own scope;
    // Fastify's encapsulation is what keeps them there.
    //
    // Fastify core registers parsers only for application/json and text/plain,
    // so this is false unless somebody added one.
    expect(ctx.app.hasContentTypeParser('application/x-www-form-urlencoded')).toBe(false);
    // And the encapsulated ones are still absent from the root, which is the
    // same statement from the other direction.
    expect(ctx.app.hasContentTypeParser('application/json')).toBe(true);
  });

  it('builds at all — a duplicate parser registration fails at boot', async () => {
    // Registering `@fastify/formbody` at the root makes the SAML and token
    // plugins' own `addContentTypeParser` throw FST_ERR_CTP_ALREADY_PRESENT
    // while the app is being built. Asserting the build resolves is what turns
    // that from a runtime surprise into a failed test.
    await expect(buildTestApp()).resolves.toBeDefined();
  });

  it('delivers the token endpoint body to oidc-provider, not a drained stream', async () => {
    // The discriminator, measured. The body carries the client id, the client
    // secret and the grant type. With it replayed, oidc-provider authenticates
    // the client and then rejects the grant type: `unsupported_grant_type`.
    // Without the replay it sees an empty body and answers `invalid_request`
    // — either `no client authentication mechanism provided` (nothing to
    // authenticate with) or `failed to parse the request body` (fewer bytes
    // than content-length). Asserting the first AND denying both of the second
    // is what distinguishes "the replay works" from "the route happened to
    // return 400".
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/oidc/token',
      headers: {
        host: TEST_HOST,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({
        grant_type: 'bogus',
        client_id: 'boundary',
        client_secret: boundarySecret,
      }).toString(),
    });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error).toBe('unsupported_grant_type');
    expect(body.error_description ?? '').not.toContain('client authentication');
    expect(body.error_description ?? '').not.toContain('request body');
  });

  it('routes an OIDC path to oidc-provider at all, proving the mount prefix is stripped', async () => {
    // Without the prefix strip, oidc-provider's router matches nothing and
    // answers a bare Koa 404 with the text "Not Found" for every route here.
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/oidc/.well-known/openid-configuration',
      headers: { host: TEST_HOST },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toBe('Not Found');
    expect(JSON.parse(res.body).issuer).toBe(`http://${TEST_HOST}/oidc`);
  });

  it('lets a form-encoded POST reach the provider on the catch-all', async () => {
    // The catch-all had no parser for `application/x-www-form-urlencoded` and
    // answered 415 to every client before the handler ran. The parser there
    // parses nothing: it hands the stream straight back so `request.raw` is
    // still unread when oidc-provider takes the socket.
    //
    // This used to assert against `/token/revocation` and
    // `/token/introspection`, which were then the only form-encoded POSTs
    // reaching the catch-all. They are Syntra's own routes now, so the
    // assertion moved to `/me` -- UserInfo accepts a form-encoded POST
    // carrying `access_token`, and it is still oidc-provider's.
    //
    // What this asserts is that the request got as far as oidc-provider *and*
    // that oidc-provider could read the body. 415 is Fastify refusing in front
    // of it; 404 is the route not existing at all.
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/oidc/me',
      headers: { host: TEST_HOST, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ access_token: 'nonsense' }).toString(),
    });

    expect(res.statusCode).not.toBe(415);
    expect(res.statusCode).not.toBe(404);
    // oidc-provider's own refusal of the made-up token, not Fastify's.
    expect(res.statusCode).toBe(401);
  });

  it('authenticates a client on revocation and introspection, and nowhere else', async () => {
    // THIS REPLACES A TEST THAT PINNED THE OPPOSITE, deliberately.
    //
    // The old boundary: Syntra authenticates clients for `/token` itself and
    // hands oidc-provider a *placeholder* secret, so every other
    // client-authenticated endpoint answered `invalid_client` to a client
    // presenting its real one. That was recorded here as a known limit.
    //
    // Revocation and introspection are Syntra's own routes now, registered in
    // the token plugin ahead of the catch-all and authenticated against the
    // stored hash. The seam has MOVED, not gone: everything else oidc-provider
    // owns still cannot see a real secret, and that is still correct, because
    // the placeholder is what keeps `/token` safe.
    for (const path of ['/oidc/token/revocation', '/oidc/token/introspection']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: path,
        headers: { host: TEST_HOST, 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({
          token: 'nonsense',
          client_id: 'boundary',
          client_secret: boundarySecret,
        }).toString(),
      });
      expect(res.statusCode, path).toBe(200);
    }
  });

  it('still refuses a wrong secret on those endpoints', async () => {
    // The other half. Authenticating the client is only an improvement if a
    // client that fails to authenticate is still refused.
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/oidc/token/revocation',
      headers: { host: TEST_HOST, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({
        token: 'nonsense',
        client_id: 'boundary',
        client_secret: 'not-the-secret',
      }).toString(),
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).error).toBe('invalid_client');
  });
  it('parses a form body inside the SAML plugin, where one is registered', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/saml/sso',
      headers: {
        host: TEST_HOST,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: new URLSearchParams({ SAMLRequest: '' }).toString(),
    });
    // The handler read `request.body` and found an empty SAMLRequest. A 415
    // would mean no parser; a 500 would mean `request.body` was undefined.
    expect(res.statusCode).toBe(400);
    expect(res.statusCode).not.toBe(415);
  });
});

describe('the catch-all serves only oidc-provider routes', () => {
  const form = { host: TEST_HOST, 'content-type': 'application/x-www-form-urlencoded' };

  it('answers 404 for case and trailing-slash variants of Syntra-owned paths', async () => {
    // oidc-provider's router folds case and drops a trailing slash; Fastify's
    // does not. Each of these used to reach oidc-provider directly, past the
    // client authentication Syntra performs on the exact path.
    const variants: Array<[string, string]> = [
      ['POST', '/oidc/token/'],
      ['POST', '/oidc/Token'],
      ['POST', '/oidc/TOKEN/'],
      ['POST', '/oidc/token/revocation/'],
      ['POST', '/oidc/token/Revocation'],
      ['POST', '/oidc/token/introspection/'],
      ['POST', '/oidc/Token/Introspection'],
      ['GET', '/oidc/session/end/'],
      ['GET', '/oidc/Session/End'],
      ['GET', '/oidc/JWKS'],
      ['GET', '/oidc/interaction/abc/'],
    ];
    for (const [method, url] of variants) {
      const res = await ctx.app.inject({
        method: method as 'GET' | 'POST',
        url,
        headers: form,
        ...(method === 'POST'
          ? {
              payload: new URLSearchParams({
                grant_type: 'client_credentials',
                client_id: 'boundary',
                client_secret: 'syntra-verified',
                token: 'nonsense',
              }).toString(),
            }
          : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  it('still serves the provider routes with a trailing slash or other case', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/oidc/.well-known/OpenID-Configuration/',
      headers: { host: TEST_HOST },
    });
    expect(res.statusCode).toBe(200);
  });

  it('refuses the old literal placeholder as a client secret', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/oidc/token',
      headers: form,
      payload: new URLSearchParams({
        grant_type: 'bogus',
        client_id: 'boundary',
        client_secret: 'syntra-verified',
      }).toString(),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_client');
  });

  it('does not use a fixed placeholder', async () => {
    const { PROVIDER_CLIENT_SECRET } = await import('./oidc-op.js');
    expect(PROVIDER_CLIENT_SECRET).not.toBe('syntra-verified');
    expect(PROVIDER_CLIENT_SECRET.length).toBeGreaterThanOrEqual(43);
  });

  it('verifies a lowercase basic scheme instead of skipping it', async () => {
    // `startsWith('Basic ')` skipped `basic …`, and the header went to
    // oidc-provider unverified, where the scheme is case-insensitive.
    for (const secret of ['syntra-verified', 'not-the-secret']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/oidc/token',
        headers: {
          ...form,
          authorization: `basic ${Buffer.from(`boundary:${secret}`).toString('base64')}`,
        },
        payload: new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
      });
      expect(res.statusCode, secret).toBe(401);
      expect(res.json().error).toBe('invalid_client');
    }
  });

  it('accepts a lowercase basic scheme carrying the real secret', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/oidc/token/revocation',
      headers: {
        ...form,
        authorization: `basic ${Buffer.from(`boundary:${boundarySecret}`).toString('base64')}`,
      },
      payload: new URLSearchParams({ token: 'nonsense' }).toString(),
    });
    expect(res.statusCode).toBe(200);
  });

  it('refuses an Authorization header it cannot parse', async () => {
    for (const authorization of ['Bearer abc', 'Basic', 'Basic !!!', 'Digest x']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/oidc/token',
        headers: { ...form, authorization },
        payload: new URLSearchParams({
          grant_type: 'bogus',
          client_id: 'boundary',
          client_secret: boundarySecret,
        }).toString(),
      });
      expect(res.statusCode, authorization).toBe(401);
    }
  });
});

describe('back-channel logout is advertised', () => {
  it('says so in the discovery document', async () => {
    // A relying party decides whether to register a `backchannel_logout_uri`
    // by reading this. Delivering logout tokens while advertising nothing
    // would mean no correctly-written client ever asks for one.
    const res = await ctx.app.inject({
      method: 'GET',
      url: '/oidc/.well-known/openid-configuration',
      headers: { host: TEST_HOST },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
    });
  });
});
