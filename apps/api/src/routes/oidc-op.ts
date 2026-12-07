import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { PassThrough } from 'node:stream';
import { createPrivateKey, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Provider from 'oidc-provider';
import { exportJWK } from 'jose';
import {
  collectSubjectFacts,
  ensureActiveKey,
  listClaimMappings,
  listOidcClients,
  noteAccountUse,
  type MasterKeyProvider,
  publishedKeys,
  readSigningKeyPem,
  resolveClaims,
} from '@syntra/core';
import { withTenant } from '@syntra/db';
import { DEVICE_CODE_GRANT, providerFor, type ProviderDeps } from '@syntra/protocols';
import { assertProtocolHost, tenantProtocolIdentity } from './protocol-identity.js';

export interface OidcRouteOptions {
  publicUrl: string;
  keyProvider: MasterKeyProvider;
  sessionSecret: string;
  authRateLimitMax: number;
  authRateLimitTenantMax: number;
}

/** The path everything OIDC is mounted under, and the prefix stripped below. */
export const OIDC_MOUNT = '/oidc';

/**
 * The `client_secret` every client's metadata carries into `oidc-provider`.
 *
 * Syntra holds only a SHA-256 hash of the real secret, so it cannot hand
 * oidc-provider the value the library would need for its own client
 * authentication (`lib/shared/client_auth.js` compares the presented secret
 * against `client.clientSecret` with `constantEquals`). The token endpoint
 * therefore authenticates the client itself, against the stored hash and in
 * constant time, and then rewrites the credential it forwards to carry this
 * placeholder — so oidc-provider's own check passes on a request Syntra has
 * already authenticated, and fails on one it has not.
 *
 * Exported so `oidc-token.ts` substitutes exactly what `loadClients` below
 * registered. Two literals that had to agree would eventually stop agreeing,
 * and the symptom would be `invalid_client` on every token exchange.
 *
 * Random per process, never a constant in the source: anyone who knows it can
 * authenticate as any client at an endpoint oidc-provider serves itself. It
 * never needs to agree across hosts. Each process substitutes it only into
 * requests it hands its own cached Provider, and oidc-provider keeps static
 * client metadata in memory, not in the adapter, so no stored record carries
 * it. Nothing derives keys from it either: signing is RS256 only and
 * `client_secret_jwt` is not an auth method a client can register.
 */
export const PROVIDER_CLIENT_SECRET = randomBytes(32).toString('base64url');

/**
 * The oidc-provider routes the catch-all may hand over, by method.
 *
 * oidc-provider's router matches case-insensitively and drops one trailing
 * slash (`lib/helpers/router.js`); Fastify's does neither. Without this list,
 * `POST /oidc/token/` or `/oidc/Token` missed Syntra's own route, fell through
 * to the catch-all and reached oidc-provider's token endpoint directly, past
 * every check `oidc-token.ts` makes. The same was true of revocation,
 * introspection and `GET /session/end`.
 *
 * Every path Syntra serves itself is absent, so a variant of one is a 404.
 * `/request` is pushed authorization: it only stores a request that `/auth`
 * then runs through the interaction like any other.
 */
const PROVIDER_ROUTES: ReadonlyArray<{ path: RegExp; methods: ReadonlySet<string> }> = [
  { path: /^\/auth$/, methods: new Set(['GET', 'HEAD']) },
  { path: /^\/auth\/[A-Za-z0-9_-]+$/, methods: new Set(['GET', 'HEAD']) },
  { path: /^\/me$/, methods: new Set(['GET', 'HEAD', 'POST', 'OPTIONS']) },
  {
    path: /^\/\.well-known\/(openid-configuration|oauth-authorization-server)$/,
    methods: new Set(['GET', 'HEAD', 'OPTIONS']),
  },
  { path: /^\/session\/end\/confirm$/, methods: new Set(['POST']) },
  { path: /^\/session\/end\/success$/, methods: new Set(['GET', 'HEAD']) },
  { path: /^\/request$/, methods: new Set(['POST', 'OPTIONS']) },
  // No device route, on purpose. `/device/auth` is Syntra's in
  // `oidc-token.ts`, which authenticates the client and checks the client's
  // switch; `/device` and `/device/:uid` are the library's verification
  // pages, replaced by `/api/portal/device/*` in `oidc-device.ts`.
  // CORS preflight only. The POSTs themselves are Syntra's routes.
  {
    path: /^\/(token|token\/revocation|token\/introspection|jwks)$/,
    methods: new Set(['OPTIONS']),
  },
];

/**
 * Whether the catch-all may hand this request to oidc-provider.
 *
 * `path` is normalised the way oidc-provider's router will see it: mount
 * prefix and query removed, one trailing slash dropped, ASCII case folded. A
 * path with a percent sign or a non-ASCII character is refused outright, since
 * the two routers decode and fold those differently.
 */
export function isProviderRoute(method: string, rawUrl: string): boolean {
  const pathname = (rawUrl.split('?')[0] ?? '').split('#')[0] ?? '';
  if (!pathname.startsWith(`${OIDC_MOUNT}/`)) return false;
  if (/[%\\\u0000-\u001f\u007f-￿]/.test(pathname)) return false;
  let path = pathname.slice(OIDC_MOUNT.length);
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  path = path.toLowerCase();
  // Case-folded, so the uid pattern above sees lower case only; that is fine,
  // it is a shape check, and oidc-provider looks the uid up itself.
  return PROVIDER_ROUTES.some(
    (route) => route.methods.has(method.toUpperCase()) && route.path.test(path),
  );
}

/**
 * The request object `oidc-provider` is handed.
 *
 * Two adaptations, both required, both established by spike:
 *
 * 1. **`url` has the mount prefix removed.** oidc-provider's router registers
 *    `/token`, `/auth`, `/jwks` and matches them against `ctx.path`
 *    (`lib/helpers/initialize_app.js`). Handing it `/oidc/token` unchanged
 *    returns a bare Koa 404 for every OIDC route.
 * 2. **`originalUrl` keeps the prefix.** `ctx.oidc.urlFor` derives the mount
 *    path as `originalUrl.substring(0, originalUrl.indexOf(request.url))`
 *    (`lib/helpers/oidc_context.js:86`). Strip the prefix without this and the
 *    discovery document advertises `http://host/token` — the prefix silently
 *    vanishes from every URL a relying party consumes.
 *
 * `body` is non-null only for the token endpoint, which had to parse the form
 * to check the client secret and the authorization decision first. A consumed
 * stream cannot be read again, so the bytes are replayed through a
 * `PassThrough` carrying the properties Koa reads. Everything else hands
 * oidc-provider the untouched raw request.
 *
 * `headers` overrides the ones the request arrived with, and is honoured only
 * on the replay path. The token endpoint uses it to present
 * `PROVIDER_CLIENT_SECRET` in place of the secret the client sent, since
 * oidc-provider authenticates the client a second time against the metadata it
 * was given. Whoever changes the replayed bytes must change `content-length`
 * with them: oidc-provider reads the body itself and rejects a request whose
 * size does not match the header (`lib/shared/selective_body.js`).
 */
export function requestForProvider(
  raw: IncomingMessage,
  body: Buffer | null,
  headers: IncomingHttpHeaders = raw.headers,
): IncomingMessage {
  const originalUrl = raw.url ?? '/';
  const url = originalUrl.startsWith(OIDC_MOUNT)
    ? originalUrl.slice(OIDC_MOUNT.length) || '/'
    : originalUrl;

  if (body === null) return Object.assign(raw, { url, originalUrl });

  const replay = new PassThrough();
  replay.end(body);
  return Object.assign(replay, {
    method: raw.method,
    headers,
    httpVersion: raw.httpVersion,
    httpVersionMajor: raw.httpVersionMajor,
    httpVersionMinor: raw.httpVersionMinor,
    rawHeaders: raw.rawHeaders,
    socket: raw.socket,
    connection: raw.socket,
    trailers: {},
    rawTrailers: [],
    complete: false,
    url,
    originalUrl,
  }) as unknown as IncomingMessage;
}

/**
 * The tenant's `Provider`, built on first use and cached.
 *
 * The issuer comes from `tenantProtocolIdentity` and the request's Host is
 * checked against it first. `oidc-provider` stamps the issuer into every `iss`
 * claim and into the discovery document, and a relying party validates it — so
 * deriving it from the header would let an attacker choose the value their own
 * token is checked against.
 */
export async function oidcProviderFor(
  request: FastifyRequest,
  options: OidcRouteOptions,
): Promise<Provider> {
  const tenant = await request.db((tx) =>
    tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
  );
  const identity = tenantProtocolIdentity(tenant, options.publicUrl);
  assertProtocolHost(request, identity);

  // The generation comes with the tenant row this function reads anyway, so
  // validating the cache against every other replica's writes costs no query.
  return providerFor(
    request.tenantId,
    identity.issuer,
    oidcProviderDeps(request.tenantId, options),
    tenant.oidcConfigGeneration,
  );
}

/**
 * What a tenant's Provider is built from, read straight from the database.
 *
 * Separate from `oidcProviderFor` so a test can build a second, independent
 * Provider cache — a second replica — over exactly the production deps.
 * Everything here goes through `withTenant` for this tenant, which is what
 * `request.db` is.
 */
export function oidcProviderDeps(
  tenantId: string,
  options: Pick<OidcRouteOptions, 'keyProvider' | 'sessionSecret'>,
): ProviderDeps {
  const provider = options.keyProvider;

  return {
    findAccount: async (accountId, clientId) => {
      // The user store stays Syntra's. This is the only thing oidc-provider
      // ever learns about a person, and it learns it from the same claim
      // engine SAML uses.
      const result = await withTenant(tenantId, async (tx) => {
        const user = await tx.user.findUnique({ where: { id: accountId } });
        if (!user || user.status !== 'active') return null;
        const oidcClient = clientId
          ? await tx.oidcClient.findFirst({ where: { clientId } })
          : null;
        const facts = await collectSubjectFacts(tx, accountId);
        const mappings = oidcClient
          ? await listClaimMappings(tx, oidcClient.applicationId, 'oidc')
          : [];
        return { user, facts, mappings, applicationId: oidcClient?.applicationId ?? null };
      });
      if (!result) return null;

      // An application asking for this person's claims -- a code exchange, a
      // refresh, userinfo -- is the application in use, including when no
      // new sign-in reached `authorize()`. Throttled and never throws.
      if (result.applicationId !== null) {
        await noteAccountUse(tenantId, {
          userId: accountId,
          applicationId: result.applicationId,
          now: new Date(),
        });
      }

      const claims: Record<string, unknown> = {};
      for (const claim of resolveClaims(result.mappings, result.facts, 'oidc')) {
        claims[claim.name] = claim.values.length === 1 ? claim.values[0] : claim.values;
      }
      // Two claims are always present because a relying party has nowhere else
      // to get them; everything else is what the tenant mapped.
      claims.preferred_username ??= result.user.login;
      claims.name ??= result.user.displayName;
      return { accountId, claims };
    },

    loadClients: async () => {
      const clients = await listOidcClients(tenantId);
      return clients.map((c) => ({
        client_id: c.clientId,
        // The placeholder. `registerOidcTokenRoutes` performs client
        // authentication against the stored SHA-256 hash in constant time
        // before oidc-provider sees the request, and then substitutes this
        // value into the credential it forwards — oidc-provider compares the
        // metadata field itself, and putting the real secret here would mean
        // holding it recoverably.
        client_secret: PROVIDER_CLIENT_SECRET,
        redirect_uris: c.redirectUris,
        post_logout_redirect_uris: c.postLogoutRedirectUris,
        // Derived, never read straight off `grantTypes`. The admin API refuses
        // `client_credentials` there, so the flag is the only way it can be on
        // — one place to look when asking which clients bypass authorize().
        //
        // `refreshTokenTtlSeconds: 0` means "no refresh tokens for this
        // client", and this is where that is made true: withholding the grant
        // is stronger than declining to issue at the code exchange, because it
        // also refuses the refresh grant itself, so a token issued before the
        // setting changed cannot go on rotating forever.
        grant_types: [
          ...c.grantTypes.filter(
            (g) => g !== 'refresh_token' || c.refreshTokenTtlSeconds > 0,
          ),
          ...(c.clientCredentialsEnabled ? ['client_credentials'] : []),
          // The same rule for the device grant: one flag, and no way to
          // register the grant type by name.
          ...(c.deviceGrantEnabled ? [DEVICE_CODE_GRANT] : []),
        ],
        response_types: c.grantTypes.includes('authorization_code') ? ['code'] : [],
        scope: c.scopes.join(' '),
        token_endpoint_auth_method: c.tokenEndpointAuthMethod,
        id_token_signed_response_alg: c.idTokenSignedResponseAlg,
        // Registered so oidc-provider accepts the client and advertises the
        // capability. The tokens Syntra sends on its OWN revocations are
        // minted and delivered by `access/logout-delivery.ts` -- a
        // deactivation is not a session lifecycle event the library knows
        // about, so leaving delivery to it would cover logout and miss every
        // case an administrator actually reaches for.
        ...(c.backchannelLogoutUri
          ? {
              backchannel_logout_uri: c.backchannelLogoutUri,
              backchannel_logout_session_required:
                c.backchannelLogoutSessionRequired ?? false,
            }
          : {}),
        // Lifted off by `providerFor` before oidc-provider sees the metadata.
        // Stored, validated and returned by the admin API since Task 13, and
        // read by nothing until now.
        syntraTtl: {
          accessToken: c.accessTokenTtlSeconds,
          refreshToken: c.refreshTokenTtlSeconds,
        },
      }));
    },

    // The PRIVATE JWKs, because oidc-provider signs with them. The published
    // `/oidc/jwks` route below serves only the public halves, and a test
    // asserts no `d` appears there. Both published keys are handed over, so a
    // token signed with the outgoing key during a rollover still verifies.
    jwks: async () => {
      await ensureActiveKey(tenantId, provider, 'oidc');
      const published = await publishedKeys(tenantId, 'oidc');
      const keys: Record<string, unknown>[] = [];
      for (const key of published) {
        const pem = await readSigningKeyPem(tenantId, provider, 'oidc', key.kid);
        if (!pem) continue;
        const jwk = (await exportJWK(createPrivateKey(pem))) as Record<string, unknown>;
        keys.push({ ...jwk, kid: key.kid, alg: key.alg, use: 'sig' });
      }
      return { keys };
    },

    interactionUrl: (uid) => `${OIDC_MOUNT}/interaction/${uid}`,
    cookieKeys: [options.sessionSecret],
  };
}

export async function registerOidcRoutes(
  app: FastifyInstance,
  options: OidcRouteOptions,
): Promise<void> {
  // Served by Syntra rather than by oidc-provider, so the Host check runs
  // first and so the published document contains only public key halves.
  app.get('/jwks', async (request, reply) => {
    const tenant = await request.db((tx) =>
      tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
    );
    assertProtocolHost(request, tenantProtocolIdentity(tenant, options.publicUrl));

    await ensureActiveKey(
      request.tenantId, options.keyProvider, 'oidc',
    );
    const keys = await publishedKeys(request.tenantId, 'oidc');
    return reply
      .type('application/jwk-set+json')
      .header('cache-control', 'public, max-age=300')
      .send({ keys: keys.map((key) => key.publicJwk) });
  });

  /**
   * `verification_uri`, RFC 8628 section 3.2: the address a device shows.
   *
   * oidc-provider publishes this path in the device authorization response
   * and would serve its own page here. Syntra's web application has the page
   * instead, at `/device`, behind normal sign-in, so the browser is sent
   * there. `verification_uri_complete` carries the code in `user_code`; it is
   * passed on only if it looks like one, and the page still asks for
   * confirmation.
   *
   * GET on this exact path only. Any other method or spelling falls to the
   * catch-all, which hands oidc-provider none of its device routes.
   */
  app.get('/device', async (request, reply) => {
    const raw = (request.query as Record<string, unknown> | undefined)?.user_code;
    const code = typeof raw === 'string' && /^[A-Za-z0-9-]{1,32}$/.test(raw) ? raw : null;
    return reply.redirect(code === null ? '/device' : `/device?user_code=${code}`, 302);
  });

  /**
   * Everything else — discovery, authorization, userinfo, revocation,
   * introspection, end_session — is oidc-provider's.
   *
   * `reply.hijack()` tells Fastify to stop managing the response; from that
   * point oidc-provider owns the socket. **This plugin registers no body
   * parser**, so the raw stream reaches oidc-provider untouched. Fastify core
   * parses only `application/json` and `text/plain`; the
   * `application/x-www-form-urlencoded` bodies these endpoints receive pass
   * through, and `oidc-boundary.test.ts` asserts nothing has added a parser at
   * the root.
   */
  /**
   * A parser that parses nothing, so a form-encoded POST is not refused before
   * the handler runs.
   *
   * Fastify answers 415 for a content type it has no parser for, and it does
   * that in front of the route — so `POST /oidc/revocation` and
   * `POST /oidc/introspection` answered "Unsupported Media Type" to every
   * client, while the discovery document advertised both. Verified against a
   * running deployment, not inferred.
   *
   * This is the stream form of `addContentTypeParser`, not the `parseAs` form
   * the token endpoint uses: it hands `payload` straight back without reading
   * a byte, so `request.raw` is still unread when oidc-provider takes the
   * socket. Consuming it here — which is what any real parser does — would
   * leave oidc-provider waiting on a stream that had already ended.
   *
   * Registered inside this plugin, like the token endpoint's own. The root
   * instance still has no urlencoded parser, and `oidc-boundary.test.ts`
   * asserts exactly that.
   */
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    (_request, payload, done) => done(null, payload),
  );

  app.all('/*', async (request: FastifyRequest, reply: FastifyReply) => {
    // Before the tenant lookup: a refused path costs nothing.
    if (!isProviderRoute(request.method, request.raw.url ?? '/')) {
      return reply.callNotFound();
    }
    const provider = await oidcProviderFor(request, options);
    reply.hijack();
    await provider.callback()(requestForProvider(request.raw, null), reply.raw);
  });
}
