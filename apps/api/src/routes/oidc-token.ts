import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  artifactExpired,
  artifactRevokeByGrantId,
  consumeAuthorizationDecision,
  findOidcClient,
  recordEvent,
  verifyClientSecret,
} from '@syntra/core';
import { DEVICE_CODE_GRANT, DEVICE_POLL_INTERVAL_SECONDS } from '@syntra/protocols';
import { authRateLimit, perTenantRateLimit, tenantAndIpKey } from '../plugins/rate-limit.js';
import {
  oidcProviderFor,
  PROVIDER_CLIENT_SECRET,
  requestForProvider,
  type OidcRouteOptions,
} from './oidc-op.js';

/**
 * The fields Control 2 reads off a stored authorization code.
 *
 * `accountId`, `clientId` and `consumed` are all on the instance at runtime —
 * `consumed` because `lib/models/mixins/consumable.js` lists it in
 * `IN_PAYLOAD`, so `find()` restores it — but `@types/oidc-provider` 9.11.1
 * declares `consumed` on `RefreshToken` and `PushedAuthorizationRequest` and
 * omits it from `AuthorizationCode`, which is the one model that needs it
 * here. Narrowed in one place, and pinned by the contract block in
 * `oidc-token.test.ts` so the omission cannot become a wrong assumption.
 */
interface StoredCode {
  accountId?: unknown;
  clientId?: unknown;
  consumed?: unknown;
}

interface ClientCredentials {
  clientId: string;
  secret: string;
  /** Which mechanism carried them, because the substitution has to use it too. */
  via: 'basic' | 'post';
}

/**
 * The client credentials a token request presented, or null for a public
 * client authenticating with PKCE alone.
 *
 * Both `client_secret_basic` (the Authorization header) and
 * `client_secret_post` (a form field) are read, because a client may use
 * either and refusing the one a client happens to use is a support ticket.
 * RFC 6749 section 2.3.1 percent-encodes both halves of the Basic credential.
 */
function presentedCredentials(
  request: FastifyRequest,
  params: URLSearchParams,
): ClientCredentials | 'malformed' | null {
  const header = request.headers.authorization;
  if (header !== undefined) {
    // The scheme is case-insensitive (RFC 9110 section 11.1), and oidc-provider
    // reads it that way. A header this does not parse is refused rather than
    // skipped: skipping it forwarded `basic <placeholder>` unverified.
    const match = /^basic +([A-Za-z0-9+/]+={0,2}) *$/i.exec(header);
    if (!match) return 'malformed';
    const decoded = Buffer.from(match[1]!, 'base64').toString('utf8');
    const index = decoded.indexOf(':');
    if (index <= 0) return 'malformed';
    try {
      return {
        clientId: decodeURIComponent(decoded.slice(0, index)),
        secret: decodeURIComponent(decoded.slice(index + 1)),
        via: 'basic',
      };
    } catch {
      // A URIError, and nothing else can be thrown here. The bytes are not
      // repeated back: an error_description quoting what arrived would echo
      // half a credential into whatever logs the client's response.
      return 'malformed';
    }
  }
  const clientId = params.get('client_id');
  const secret = params.get('client_secret');
  if (clientId === null || secret === null) return null;
  return { clientId, secret, via: 'post' };
}

/**
 * The request oidc-provider is handed, with the client secret replaced.
 *
 * oidc-provider authenticates the client a second time, against the
 * `client_secret` in the metadata it was built with
 * (`lib/shared/client_auth.js` → `Client#compareClientSecret`). Syntra stores
 * only a SHA-256 hash and therefore registered `PROVIDER_CLIENT_SECRET` there,
 * so the credential the client actually sent would fail that comparison and no
 * token exchange would ever complete. The substitution below is what closes
 * that gap, and it is safe in exactly one direction: it happens only after
 * `verifyClientSecret` returned true against the stored hash, so a request
 * Syntra did not authenticate never carries the placeholder.
 *
 * The mechanism is preserved rather than normalised. A client registered for
 * `client_secret_basic` that presents a form field — or the reverse — is
 * oidc-provider's to reject, and rewriting one into the other would take that
 * decision away from it.
 */
function substitutedRequest(
  headers: IncomingHttpHeaders,
  body: Buffer,
  params: URLSearchParams,
  credentials: ClientCredentials | null,
): { headers: IncomingHttpHeaders; body: Buffer } {
  if (credentials === null) return { headers, body };

  if (credentials.via === 'basic') {
    // RFC 6749 section 2.3.1: both halves percent-encoded before the base64.
    const encoded = Buffer.from(
      `${encodeURIComponent(credentials.clientId)}:${encodeURIComponent(PROVIDER_CLIENT_SECRET)}`,
      'utf8',
    ).toString('base64');
    return { headers: { ...headers, authorization: `Basic ${encoded}` }, body };
  }

  const substituted = new URLSearchParams(params);
  substituted.set('client_secret', PROVIDER_CLIENT_SECRET);
  const replacement = Buffer.from(substituted.toString(), 'utf8');
  // `content-length` moves with the bytes. oidc-provider reads the body itself
  // and throws `request size did not match content length` otherwise, which
  // would surface as `invalid_request` on every post-authenticated client.
  return {
    headers: { ...headers, 'content-length': String(replacement.byteLength) },
    body: replacement,
  };
}

/**
 * The second of the two independent controls behind spec section 7's
 * chokepoint.
 *
 * The first is `syntraAuthorizePrompt`, which forces every authorization
 * request out to Syntra's interaction route. It is one deleted line in a file
 * whose purpose is not obvious, and it depends on `ctx.oidc.result` semantics
 * internal to `oidc-provider`. This one is in Syntra's own route, reads
 * Syntra's own table, and does not touch `oidc-provider`'s configuration at
 * all — so no single edit removes both, which is the whole point of having
 * two. `oidc-token.test.ts` mints a genuine authorization code with no
 * interaction behind it and asserts this refuses it.
 *
 * The ordering is deliberate. A code that is **unknown, expired or already
 * consumed** is handed to oidc-provider untouched, because its own replay
 * detection revokes the entire grant when a consumed code is presented a
 * second time — refusing here first would answer with the same status and lose
 * that revocation. Only a code that is live, and for which no decision exists,
 * is refused here.
 *
 * `refresh_token` and `client_credentials` are not checked. A refresh token
 * descends from a code that was checked, and re-checking would demand a fresh
 * interaction for every refresh. Client credentials authenticate a *client*
 * and involve no user, no session and no policy decision to bypass; the
 * control there is the client secret.
 */
async function refuseWithoutDecision(
  request: FastifyRequest,
  provider: Awaited<ReturnType<typeof oidcProviderFor>>,
  params: URLSearchParams,
): Promise<{ error: string; error_description: string } | null> {
  const code = params.get('code');
  if (code === null || code === '') return null;

  const stored = (await provider.AuthorizationCode.find(code)) as StoredCode | undefined;
  if (!stored || stored.consumed) return null;

  const accountId = stored.accountId;
  const clientId = stored.clientId;
  if (typeof accountId !== 'string' || typeof clientId !== 'string') return null;

  if (await consumeAuthorizationDecision(request.tenantId, accountId, clientId)) {
    return null;
  }

  await request.db((tx) =>
    recordEvent(tx, {
      actorUserId: accountId,
      action: 'oidc.decision_missing',
      targetType: 'User',
      targetId: accountId,
      outcome: 'failure',
      sourceIp: request.ip,
      payload: {
        clientId,
        reason: 'no live authorize() decision for this authorization code',
      },
    }),
  );

  return {
    error: 'invalid_grant',
    error_description: 'This authorization was not granted by this identity provider',
  };
}

/** The scopes a user token carries. A machine token may never carry one. */
const USER_SCOPES = new Set(['openid', 'profile', 'email', 'offline_access']);

/**
 * The client credentials arm.
 *
 * This grant issues a token with no `authorize()` decision behind it — the one
 * path in the product that does, accepted deliberately by ruling A2-5 because
 * it authenticates a client rather than a person. The exemption is only
 * defensible while it stays bounded, and these are the bounds:
 *
 * - The client must have **authenticated**. RFC 6749 section 4.4 gives this
 *   grant to confidential clients only, and ruling A2-5 accepts the exemption
 *   on the stated grounds that "the control there is the client secret" — so a
 *   request that presents no credential at all has no control on it whatever.
 *   A client registered with `token_endpoint_auth_method: none` is honoured by
 *   `oidc-provider` at `/token`, which means that without this line the only
 *   thing standing between an anonymous caller and a bearer token is knowledge
 *   of a `client_id`: a value that appears in integration tickets,
 *   configuration files and error messages, and is not a secret. Checked
 *   first, before anything is read or written, so an unauthenticated caller
 *   also cannot reach the audit write below.
 * - The client must have been enabled for it explicitly. Checked here against
 *   Syntra's own row rather than relying on `oidc-provider`'s `grant_types`,
 *   which is derived from the same flag — two reads of one fact, so a bug in
 *   the derivation fails closed rather than opening the grant.
 * - The requested scopes must not include any a user token carries, so the
 *   result cannot be presented where a user token is accepted.
 * - Whatever is authorized is audited under its own action, so the set of
 *   tokens issued without a policy decision is enumerable.
 *
 * The event records that *Syntra* permitted issuance. `oidc-provider` may
 * still refuse afterwards for a protocol reason — an unregistered scope, a
 * malformed request — so the event means "this passed the checks that stand in
 * for a policy decision", which is exactly the question it exists to answer.
 * It is written only after the client has authenticated: an event that an
 * anonymous caller can append is not a record an investigation can trust, and
 * `oidc.client_credentials_authorized` is the one the README tells an auditor
 * to read.
 */
async function guardClientCredentials(
  request: FastifyRequest,
  params: URLSearchParams,
): Promise<{ error: string; error_description: string } | null> {
  // The credential itself was already verified against the stored hash by the
  // handler below; what this establishes is that there WAS one. A caller that
  // presented nothing has been past no check at all.
  //
  // `'malformed'` lands here too, and must: it is not an object, so letting it
  // through would read `.clientId` off the string.
  const credentials = presentedCredentials(request, params);
  if (credentials === null || credentials === 'malformed') {
    return { error: 'invalid_client', error_description: 'Client authentication failed' };
  }

  const clientId = credentials.clientId;
  if (clientId === '') {
    return { error: 'invalid_client', error_description: 'Client authentication failed' };
  }

  const record = await findOidcClient(request.tenantId, clientId);
  if (!record?.clientCredentialsEnabled) {
    return {
      error: 'unauthorized_client',
      error_description: 'This client is not enabled for the client credentials grant',
    };
  }

  const requested = (params.get('scope') ?? '').split(' ').filter((s) => s !== '');
  const overlap = requested.filter((s) => USER_SCOPES.has(s));
  if (overlap.length > 0) {
    return {
      error: 'invalid_scope',
      error_description: `A client credentials token may not carry ${overlap.join(', ')}`,
    };
  }

  await request.db((tx) =>
    recordEvent(tx, {
      // No user. That is the point, and a null actor is the honest record of
      // it rather than an invented service account.
      actorUserId: null,
      action: 'oidc.client_credentials_authorized',
      targetType: 'Application',
      targetId: record.applicationId,
      outcome: 'success',
      sourceIp: request.ip,
      payload: { clientId, scope: requested, noPolicyDecision: true },
    }),
  );
  return null;
}

/** The fields the device arm reads off a stored device code. */
interface StoredDeviceCode {
  accountId?: unknown;
  clientId?: unknown;
  consumed?: unknown;
  error?: unknown;
  isExpired?: unknown;
}

/**
 * How many times the ordinary allowance a polling device gets, per minute.
 *
 * A device waiting for its person polls every five seconds: twelve requests a
 * minute from one address, against a default allowance of ten for everything
 * else at this endpoint. Counted against that allowance, every device sign-in
 * that took a minute would end in 429, and would spend the tenant's ceiling
 * for authorization code exchanges while it waited. Polls are therefore
 * counted on their own, per address and per tenant, at this multiple: five
 * devices behind one address by default.
 *
 * What a poll presents is a device code of oidc-provider's own minting, which
 * cannot be guessed at any rate, so the wider allowance buys an attacker
 * nothing the narrow one withheld. A client secret presented alongside it is
 * 256 random bits and in the same position.
 */
const DEVICE_POLL_ALLOWANCE = 6;

/** The form body, once Fastify has parsed it. Read by the limiter and the handler. */
function formOf(request: FastifyRequest): URLSearchParams {
  const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
  return new URLSearchParams(body.toString('utf8'));
}

const isDevicePoll = (request: FastifyRequest): boolean =>
  formOf(request).get('grant_type') === DEVICE_CODE_GRANT;

/**
 * The client a request names, authenticated or not: the one whose credential
 * was verified, or the `client_id` field a public client sends in its place.
 */
function namedClientId(
  credentials: ClientCredentials | null,
  params: URLSearchParams,
): string {
  return credentials?.clientId ?? params.get('client_id') ?? '';
}

const DEVICE_GRANT_OFF = {
  error: 'unauthorized_client',
  error_description: 'This client is not enabled for the device grant',
} as const;

/**
 * The token endpoint.
 *
 * Its own plugin because it is the one OIDC route that must read the body
 * before oidc-provider does. The buffer parser is registered **inside this
 * plugin only** — Fastify's encapsulation keeps it away from
 * `registerOidcRoutes`, whose catch-all must hand oidc-provider an untouched
 * stream. `oidc-boundary.test.ts` asserts that separation directly rather than
 * trusting the registration order to stay right.
 */
/**
 * A token OAuth's two token-facing endpoints have to look up.
 *
 * Resolved through oidc-provider's OWN model finders rather than by reading
 * `OidcArtifact` directly. The opaque token's internal format is the library's
 * business -- it is not simply the artifact id -- and a hand-rolled parse would
 * work until the next upgrade and then fail silently, which is the worst shape
 * a token lookup can fail in.
 *
 * Access tokens first because introspection is asked about them far more often
 * than about refresh tokens, and a `token_type_hint` is optional and routinely
 * absent or wrong. Both are tried either way: RFC 7009 section 2.1 says a hint
 * that misses must not stop the server finding the token.
 */
async function findPresentedToken(
  provider: Awaited<ReturnType<typeof oidcProviderFor>>,
  token: string,
) {
  return (
    (await provider.AccessToken.find(token)) ??
    (await provider.RefreshToken.find(token)) ??
    null
  );
}

/**
 * Syntra's own client authentication, for the endpoints oidc-provider cannot
 * do it for.
 *
 * Constant-time against the stored SHA-256 hash, exactly as `/token` does it.
 * oidc-provider holds `PROVIDER_CLIENT_SECRET` and never learns the real
 * value, which is what makes `/token` safe and is also why every endpoint the
 * provider authenticates for itself refuses a client presenting its correct
 * secret. Revocation and introspection are Syntra's now, and this is the
 * reason they can be.
 *
 * Returns the client id, or null. `'malformed'` is a refusal like any other:
 * an attacker learns nothing about which half of the credential was rejected.
 */
async function authenticatedClientId(
  request: FastifyRequest,
  params: URLSearchParams,
): Promise<string | null> {
  const presented = presentedCredentials(request, params);
  if (presented === null || presented === 'malformed') return null;
  if (presented.clientId === '') return null;

  const ok = await verifyClientSecret(
    request.tenantId,
    presented.clientId,
    presented.secret,
  );
  return ok ? presented.clientId : null;
}

export async function registerOidcTokenRoutes(
  app: FastifyInstance,
  options: OidcRouteOptions,
): Promise<void> {
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'buffer' },
    (_request, body, done) => done(null, body),
  );

  // A token request presents a credential, so both rate-limit dimensions, as
  // at every other credential-presenting route. Built by hand here, not with
  // `authRateLimit`, because this is the one route where the allowance
  // depends on the body: a device poll is counted apart from everything else
  // (see `DEVICE_POLL_ALLOWANCE`), and which of the two a request is cannot
  // be known before the form is parsed. So the per-address limit runs in
  // `preHandler`, and the tenant ceiling is the first thing the handler does,
  // which keeps the order `authRateLimit` documents: a request the
  // per-address limit refused never counts against the tenant.
  const tokenCeiling = perTenantRateLimit(app, options.authRateLimitTenantMax, 'oidc-token');
  const pollCeiling = perTenantRateLimit(
    app,
    options.authRateLimitTenantMax * DEVICE_POLL_ALLOWANCE,
    'oidc-device-poll',
  );

  /**
   * One poll per device code per interval; a faster one is `slow_down`.
   *
   * oidc-provider answers every early poll `authorization_pending` and never
   * `slow_down`, so RFC 8628 section 3.5's back-off is enforced here. Counted
   * in the shared rate-limit store, so a device polling through two replicas
   * is one device. The window is a second shorter than the interval a device
   * is told: a client that waits exactly five seconds has its requests arrive
   * 4.9 and 5.1 seconds apart, and it kept its side of the bargain.
   *
   * Keyed on a hash, because the key is written to the rate-limit table and a
   * device code is a credential.
   */
  const pollPace = app.createRateLimit({
    max: 1,
    timeWindow: (DEVICE_POLL_INTERVAL_SECONDS - 1) * 1000,
    keyGenerator: (request) => {
      const deviceCode = formOf(request).get('device_code') ?? '';
      const digest = createHash('sha256').update(deviceCode, 'utf8').digest('base64url');
      return `device-code|${request.tenantId || 'unscoped'}|${digest}`;
    },
  });

  /**
   * The device arm of the token endpoint.
   *
   * oidc-provider runs the grant. What is checked here first:
   *
   * - The client has the grant turned on, read from Syntra's own row and not
   *   only from the `grant_types` derived from it, as for client credentials.
   * - The device is not polling faster than it was told.
   * - An approved code has a live `authorize()` decision behind it, recorded
   *   by the verification route (`oidc-device.ts`) when the person pressed
   *   Approve. The same second control `refuseWithoutDecision` is for an
   *   authorization code: a device code approved by any other road has none.
   *
   * A code that is unknown, pending, denied, expired, already spent or
   * another client's is handed on untouched; each has an answer of the
   * library's own, and a replayed code makes it revoke the grant.
   */
  async function guardDeviceCode(
    request: FastifyRequest,
    provider: Awaited<ReturnType<typeof oidcProviderFor>>,
    params: URLSearchParams,
    credentials: ClientCredentials | null,
  ): Promise<{ error: string; error_description: string } | null> {
    const clientId = namedClientId(credentials, params);
    const record = clientId === '' ? null : await findOidcClient(request.tenantId, clientId);
    // An unknown client is oidc-provider's to refuse, as `invalid_client`.
    if (record && !record.deviceGrantEnabled) return DEVICE_GRANT_OFF;

    const deviceCode = params.get('device_code');
    if (deviceCode === null || deviceCode === '') return null;

    const pace = await pollPace(request);
    if (!pace.isAllowed && pace.isExceeded) {
      return {
        error: 'slow_down',
        error_description: `Polling too fast. Wait ${DEVICE_POLL_INTERVAL_SECONDS} seconds longer between requests.`,
      };
    }

    const stored = (await provider.DeviceCode.find(deviceCode, {
      ignoreExpiration: true,
    })) as StoredDeviceCode | undefined;
    if (!stored) {
      // The store hides an expired artifact, so oidc-provider would call this
      // code unknown and answer `invalid_grant`. A device that waited out the
      // lifetime is owed `expired_token`, RFC 8628 section 3.5.
      if (await artifactExpired(request.tenantId, 'DeviceCode', deviceCode)) {
        return { error: 'expired_token', error_description: 'The device code has expired' };
      }
      return null;
    }
    if (stored.consumed || stored.isExpired || stored.error) return null;

    const accountId = stored.accountId;
    if (typeof accountId !== 'string' || stored.clientId !== clientId) return null;

    if (await consumeAuthorizationDecision(request.tenantId, accountId, clientId)) {
      return null;
    }

    await request.db((tx) =>
      recordEvent(tx, {
        actorUserId: accountId,
        action: 'oidc.decision_missing',
        targetType: 'User',
        targetId: accountId,
        outcome: 'failure',
        sourceIp: request.ip,
        payload: {
          clientId,
          grant: 'device_code',
          reason: 'no live authorize() decision for this device code',
        },
      }),
    );
    return {
      error: 'invalid_grant',
      error_description: 'This authorization was not granted by this identity provider',
    };
  }

  /**
   * Client authentication as `/token` does it, for a request that may also
   * come from a public client. `'refused'` is a credential that was presented
   * and is wrong or unreadable; null is none presented, which oidc-provider
   * accepts only from a client registered with no secret.
   */
  async function verifiedCredentials(
    request: FastifyRequest,
    params: URLSearchParams,
  ): Promise<ClientCredentials | null | 'refused'> {
    const presented = presentedCredentials(request, params);
    if (presented === 'malformed') return 'refused';
    if (presented === null) return null;
    // Constant-time, against the stored SHA-256 hash. oidc-provider never
    // sees the real secret.
    const ok = await verifyClientSecret(request.tenantId, presented.clientId, presented.secret);
    return ok ? presented : 'refused';
  }

  /**
   * The device authorization endpoint, RFC 8628 section 3.1.
   *
   * Syntra's route for the reason `/token` is: oidc-provider authenticates
   * the client here, and it holds only the placeholder secret. The catch-all
   * does not hand this path over in any spelling (`isProviderRoute`), so the
   * library's own handler is reached through this one or not at all.
   *
   * Refused before the library sees it unless the client has the grant
   * turned on. Nothing is audited: a public client authenticates with
   * nothing, so an event here is one any caller could write. The approval is
   * what is audited, and a person makes that.
   */
  app.post(
    '/device/auth',
    {
      ...authRateLimit(
        app,
        { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax },
        'oidc-device-authorization',
      ),
    },
    async (request, reply) => {
      const provider = await oidcProviderFor(request, options);
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const params = new URLSearchParams(body.toString('utf8'));

      const credentials = await verifiedCredentials(request, params);
      if (credentials === 'refused') {
        return reply.status(401).type('application/json').send({
          error: 'invalid_client',
          error_description: 'Client authentication failed',
        });
      }

      const clientId = namedClientId(credentials, params);
      const record = clientId === '' ? null : await findOidcClient(request.tenantId, clientId);
      if (!record) {
        return reply.status(401).type('application/json').send({
          error: 'invalid_client',
          error_description: 'Client authentication failed',
        });
      }
      if (!record.deviceGrantEnabled) {
        return reply.status(400).type('application/json').send(DEVICE_GRANT_OFF);
      }

      const forProvider = substitutedRequest(request.raw.headers, body, params, credentials);
      reply.hijack();
      await provider.callback()(
        requestForProvider(request.raw, forProvider.body, forProvider.headers),
        reply.raw,
      );
    },
  );

  app.post(
    '/token',
    {
      config: {
        rateLimit: {
          hook: 'preHandler',
          timeWindow: '1 minute',
          max: (request: FastifyRequest) =>
            isDevicePoll(request)
              ? options.authRateLimitMax * DEVICE_POLL_ALLOWANCE
              : options.authRateLimitMax,
          keyGenerator: (request: FastifyRequest) =>
            isDevicePoll(request)
              ? `${tenantAndIpKey(request)}|device-poll`
              : tenantAndIpKey(request),
        },
      },
      // The limiter now runs after the form is read, so the form is bounded.
      // A token request is a code, a verifier and a credential.
      bodyLimit: 64 * 1024,
    },
    async function (request, reply) {
      await (isDevicePoll(request) ? pollCeiling : tokenCeiling).call(this, request, reply);

      const provider = await oidcProviderFor(request, options);
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const params = new URLSearchParams(body.toString('utf8'));

      const presented = presentedCredentials(request, params);
      if (presented === 'malformed') {
        // The refusal OAuth names for this, in the words it names. Identical
        // to the one a wrong secret gets, so an attacker learns nothing about
        // which half of the credential was rejected.
        return reply.status(401).type('application/json').send({
          error: 'invalid_client',
          error_description: 'Client authentication failed',
        });
      }
      const credentials = presented;
      if (credentials !== null) {
        // Constant-time, against the stored SHA-256 hash. oidc-provider never
        // sees the real secret.
        const ok = await verifyClientSecret(
          request.tenantId,
          credentials.clientId,
          credentials.secret,
        );
        if (!ok) {
          return reply.status(401).type('application/json').send({
            error: 'invalid_client',
            error_description: 'Client authentication failed',
          });
        }
      }

      const grantType = params.get('grant_type');
      if (grantType === 'authorization_code') {
        const refusal = await refuseWithoutDecision(request, provider, params);
        if (refusal) return reply.status(400).type('application/json').send(refusal);
      } else if (grantType === 'client_credentials') {
        const refusal = await guardClientCredentials(request, params);
        if (refusal) {
          const status = refusal.error === 'invalid_client' ? 401 : 400;
          return reply.status(status).type('application/json').send(refusal);
        }
      } else if (grantType === DEVICE_CODE_GRANT) {
        const refusal = await guardDeviceCode(request, provider, params, credentials);
        if (refusal) return reply.status(400).type('application/json').send(refusal);
      }

      const forProvider = substitutedRequest(
        request.raw.headers,
        body,
        params,
        credentials,
      );

      reply.hijack();
      // The body was consumed above, so it is replayed. See
      // `requestForProvider`.
      await provider.callback()(
        requestForProvider(request.raw, forProvider.body, forProvider.headers),
        reply.raw,
      );
    },
  );

  /**
   * Token revocation, RFC 7009.
   *
   * Registered HERE, in the plugin that owns real client authentication,
   * rather than falling through to oidc-provider's catch-all where the
   * placeholder secret guarantees `invalid_client` for every client that
   * presents its true one.
   *
   * The answer is 200 whether the token existed, had already gone, or belonged
   * to somebody else. The spec requires that, and it is also the only answer
   * that does not turn this endpoint into an oracle: a 404 for "no such token"
   * and a 200 for "revoked" would let an authenticated client test guesses
   * against every other client's tokens.
   */
  const revocationConfig = {
    ...authRateLimit(
      app,
      { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax },
      'oidc-revocation',
    ),
  };

  app.post('/token/revocation', revocationConfig, async (request, reply) => {
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const params = new URLSearchParams(body.toString('utf8'));

    const clientId = await authenticatedClientId(request, params);
    if (clientId === null) {
      return reply.status(401).type('application/json').send({
        error: 'invalid_client',
        error_description: 'Client authentication failed',
      });
    }

    const token = params.get('token');
    if (token !== null && token !== '') {
      const provider = await oidcProviderFor(request, options);
      const found = await findPresentedToken(provider, token);
      // Only the issuing client may revoke. A mismatch takes the same exit as
      // a hit, above.
      if (found && found.clientId === clientId && typeof found.grantId === 'string') {
        await artifactRevokeByGrantId(request.tenantId, found.grantId);
        // Targets the USER, not the client. `AuditEvent.targetId` is a uuid
        // column and a `client_id` is a human-chosen string, so the client
        // travels in the payload -- the same shape `oidc.decision_missing`
        // above already uses for the same reason.
        const accountId =
          typeof found.accountId === 'string' ? found.accountId : null;
        await request.db((tx) =>
          recordEvent(tx, {
            actorUserId: accountId,
            action: 'oidc.token_revoked',
            targetType: 'User',
            targetId: accountId,
            outcome: 'success',
            sourceIp: request.ip,
            payload: { clientId, grantId: found.grantId },
          }),
        );
      }
    }

    return reply.status(200).type('application/json').send({});
  });

  /**
   * Token introspection, RFC 7662, with one rule the spec leaves open: a
   * client may introspect only its own tokens.
   *
   * That rule is the security property of this endpoint. Without it, a client
   * holding one token can learn the subject, scope and expiry of any other
   * token it can guess or intercept -- including tokens belonging to
   * applications it has nothing to do with.
   *
   * Every "no" is the same "no". Distinguishing expired from revoked from
   * somebody else's would answer questions the caller has no standing to ask.
   */
  app.post('/token/introspection', revocationConfig, async (request, reply) => {
    const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const params = new URLSearchParams(body.toString('utf8'));

    const clientId = await authenticatedClientId(request, params);
    if (clientId === null) {
      return reply.status(401).type('application/json').send({
        error: 'invalid_client',
        error_description: 'Client authentication failed',
      });
    }

    const inactive = { active: false };
    const token = params.get('token');
    if (token === null || token === '') {
      return reply.status(200).type('application/json').send(inactive);
    }

    const provider = await oidcProviderFor(request, options);
    const found = await findPresentedToken(provider, token);
    if (!found || found.clientId !== clientId) {
      return reply.status(200).type('application/json').send(inactive);
    }

    return reply.status(200).type('application/json').send({
      active: true,
      sub: found.accountId,
      scope: found.scope,
      client_id: found.clientId,
      token_type: 'Bearer',
      exp: found.exp,
      iat: found.iat,
    });
  });
}
