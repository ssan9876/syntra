import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  idParam,
  proxyConfigRequest,
  sameOriginPath,
  type ProxyConfigResponse,
} from '@syntra/contracts';
import {
  PERMISSIONS,
  PROXY_IDENTITY_TTL_MS,
  PROXY_SECRET_HEADER,
  ProxyConfigError,
  authorize,
  browserBindingDigest,
  browserBindingMatches,
  findActiveProxyConfig,
  findApplication,
  findProxyConfig,
  forwardAuthPath,
  isApplicationAssigned,
  newBrowserBinding,
  proxyCookieName,
  proxySecretMatches,
  proxyStateCookieName,
  proxyTokenKey,
  readProxyIdentity,
  recordEvent,
  resolveSession,
  signProxyToken,
  upsertProxyConfig,
  verifyProxyToken,
  type ProxyConfigRecord,
  type ProxyConfigView,
  type ProxyIdentity,
  type ProxyIdentityResult,
} from '@syntra/core';
import { ProblemError } from '../plugins/problem-json.js';
import { authRateLimit } from '../plugins/rate-limit.js';
import { requirePermission } from '../plugins/require-permission.js';
import { SESSION_COOKIE, requireSession } from '../plugins/require-session.js';
import { clientFacts } from '../plugins/client-facts.js';
import { assertProtocolHost, tenantProtocolIdentity } from './protocol-identity.js';
import { tenantRelyingParty } from './relying-party.js';
import { challengeRedirect } from './session-reply.js';

/**
 * Forward-auth: Syntra sign-in in front of an application that has no SAML or
 * OpenID Connect, enforced by the reverse proxy that serves it.
 *
 * Routes per Proxy application, all under
 * `/api/forward-auth/:tenant/:id`. The tenant is named in the path and the
 * hostname is not consulted (`plugins/tenant-context.ts`): the proxy calls at
 * whatever address it reaches Syntra by, and the browser on the application's
 * host.
 *
 *   verify, verify/redirect   called by the PROXY for every request
 *   start, callback, sign-out reached by the BROWSER on the application's
 *                             host, where the proxy routes this path to Syntra
 *   authorize                 reached by the browser on Syntra's own host
 *
 * The application is on another host than Syntra, so Syntra's session cookie
 * never reaches it. A sign-in therefore goes: `start` (application host) sets
 * a state cookie and sends the browser to `authorize` (Syntra host), which
 * runs `authorize()` for the application and sends it back to `callback`
 * (application host) with a signed, one-minute code. `callback` checks the
 * code against the state cookie and sets the session cookie for that host.
 *
 * What is trusted, and why:
 *
 * - WHICH application a check is for comes from the URL the proxy was
 *   configured with, never from a forwarded header. `X-Forwarded-Host` is
 *   only compared with the application's external address, and a mismatch is
 *   refused.
 * - `verify` answers only a caller that presents the application's proxy
 *   secret. That is what makes "the proxy is the only caller" a fact instead
 *   of a deployment note.
 * - `X-Forwarded-Uri` only chooses where the browser returns after sign-in.
 *   It is kept as a path, checked with `sameOriginPath` here and again at
 *   `authorize` and `callback`, and the final redirect is to a path on the
 *   host the browser is already on. No route here redirects to an address
 *   taken from a request.
 * - The cookie is signed (`proxy-token.ts`) and names one application and one
 *   Syntra session. Whether that session is still live and its person still
 *   assigned is read from the database and kept for `PROXY_IDENTITY_TTL_MS`.
 */

const STATE_COOKIE_MAX_AGE_S = 10 * 60;
const CODE_TTL_MS = 60_000;
const RETURN_TO_MAX = 2000;
const CACHE_MAX_ENTRIES = 20_000;

interface Cached<T> {
  value: T;
  expiresAt: number;
}

/**
 * What one API process remembers between checks: each Proxy application's
 * settings, and each cookie holder's answer from `readProxyIdentity`.
 *
 * Both for `PROXY_IDENTITY_TTL_MS`. A page load is tens of requests, and
 * without this each would cost the session, assignment and group reads.
 * Bounded, oldest out first. Saving an application's settings in this
 * process forgets them here; another process catches up within the TTL.
 */
export interface ForwardAuthCache {
  configs: Map<string, Cached<ProxyConfigRecord>>;
  identities: Map<string, Cached<ProxyIdentityResult>>;
  forgetApplication(applicationId: string): void;
}

export function createForwardAuthCache(): ForwardAuthCache {
  const configs = new Map<string, Cached<ProxyConfigRecord>>();
  const identities = new Map<string, Cached<ProxyIdentityResult>>();
  return {
    configs,
    identities,
    forgetApplication(applicationId) {
      configs.delete(applicationId);
    },
  };
}

function remember<T>(map: Map<string, Cached<T>>, key: string, value: T, now: number): void {
  if (map.size >= CACHE_MAX_ENTRIES) map.delete(map.keys().next().value!);
  map.set(key, { value, expiresAt: now + PROXY_IDENTITY_TTL_MS });
}

function recall<T>(map: Map<string, Cached<T>>, key: string, now: number): T | undefined {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  if (hit.expiresAt > now) return hit.value;
  map.delete(key);
  return undefined;
}

export interface ForwardAuthRouteOptions {
  publicUrl: string;
  sessionSecret: string;
  authRateLimitMax: number;
  authRateLimitTenantMax: number;
  cache: ForwardAuthCache;
}

/** Where one application's routes live, on Syntra and on the application's host. */
const prefixOf = (config: ProxyConfigRecord): string => forwardAuthPath(config.tenantId, config.applicationId);

const first = (value: string | string[] | undefined): string | undefined =>
  Array.isArray(value) ? value[0] : value;

/**
 * Whether the proxy's `X-Forwarded-Host` names the application's own host.
 *
 * One value, not a list: a list means a proxy in the chain appended to what
 * the client sent, and which entry to believe is then a guess.
 */
export function forwardedHostMatches(header: string | undefined, externalUrl: string): boolean {
  if (header === undefined || header === '' || /[\s,/@?#\\]/.test(header)) return false;
  const external = new URL(externalUrl);
  try {
    return new URL(`${external.protocol}//${header}`).host === external.host;
  } catch {
    return false;
  }
}

/**
 * A return path on the application's host, or `/`.
 *
 * Never one of this application's own forward-auth routes: returning to
 * `sign-out` after signing in would be a loop.
 */
export function proxyReturnPath(value: unknown, own: string): string {
  if (typeof value !== 'string' || value.length > RETURN_TO_MAX) return '/';
  const path = sameOriginPath(value);
  if (path === null) return '/';
  if (path === own || path.startsWith(`${own}/`) || path.startsWith(`${own}?`)) return '/';
  return path;
}

/**
 * A header value an HTTP server will send and a proxy will copy.
 *
 * Control characters are dropped. The rest is sent as UTF-8 bytes: Node only
 * writes Latin-1 header values, so the UTF-8 encoding is handed to it one
 * byte per character. An application reads `Zoë` as the bytes `5A 6F C3 AB`.
 */
export function proxyHeaderValue(value: string): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return Buffer.from(clean, 'utf8').toString('latin1');
}

function identityHeaders(config: ProxyConfigView, identity: ProxyIdentity): Record<string, string> {
  // All four, always, an empty one included: Traefik and Caddy remove a
  // client-sent header only when the answer carries that header.
  return {
    [config.userHeader]: proxyHeaderValue(identity.login),
    [config.emailHeader]: proxyHeaderValue(identity.email),
    [config.nameHeader]: proxyHeaderValue(identity.displayName),
    // A group whose name holds a comma is sent without it, so the list splits
    // into the same number of groups it was built from.
    [config.groupsHeader]: identity.groups.map((name) => proxyHeaderValue(name.replace(/,/g, ' '))).join(','),
  };
}

const stateQuery = z.object({
  state: z.string().regex(/^[0-9a-f]{64}$/),
  rd: z.string().max(RETURN_TO_MAX).optional(),
});

export async function registerForwardAuthRoutes(
  app: FastifyInstance,
  options: ForwardAuthRouteOptions,
): Promise<void> {
  const key = proxyTokenKey(options.sessionSecret);
  const { cache } = options;

  /** The settings of an active Proxy application, or a 404. */
  async function loadConfig(request: FastifyRequest): Promise<ProxyConfigRecord> {
    const parsed = idParam.safeParse(request.params);
    const named = (request.params as { tenant?: string }).tenant?.toLowerCase();
    if (!parsed.success || named !== request.tenantId) throw new ProblemError(404, 'not-found', 'Not Found');
    const { id } = parsed.data;
    const now = Date.now();
    const hit = recall(cache.configs, id, now);
    // The cache is per process, not per tenant: an id resolved for one tenant
    // must not answer under another tenant's.
    if (hit !== undefined && hit.tenantId === request.tenantId) return hit;
    const config = await request.db((tx) => findActiveProxyConfig(tx, id));
    if (!config) throw new ProblemError(404, 'not-found', 'Not Found');
    remember(cache.configs, id, config, now);
    return config;
  }

  const secure = (config: ProxyConfigRecord) => config.externalUrl.startsWith('https:');
  const sessionCookieOptions = (config: ProxyConfigRecord) => ({
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure: secure(config),
  });
  const stateCookieOptions = (config: ProxyConfigRecord) => ({
    httpOnly: true,
    sameSite: 'lax' as const,
    path: prefixOf(config),
    secure: secure(config),
  });

  app.addHook('onRequest', async (_request, reply) => {
    // Every answer here depends on a cookie or a secret. None may be stored.
    reply.header('cache-control', 'no-store');
  });

  /**
   * The check a reverse proxy makes for each request.
   *
   * `redirect` false (nginx `auth_request`, which accepts only 2xx, 401 and
   * 403): not signed in is 401 with the sign-in address in `Location`.
   * `redirect` true (Traefik, Caddy, which pass the answer to the browser):
   * not signed in is 302 for a page navigation and 401 for anything else, so
   * a script's request is not answered with a sign-in page.
   */
  async function verify(request: FastifyRequest, reply: FastifyReply, redirect: boolean) {
    const config = await loadConfig(request);
    const refuse = (reason: string) => {
      request.log.warn(
        { tenantId: request.tenantId, applicationId: config.applicationId, reason },
        `forward-auth check refused: ${reason}`,
      );
      return reply.status(403).send({ title: 'Forbidden', status: 403, reason });
    };

    if (!proxySecretMatches(first(request.headers[PROXY_SECRET_HEADER]), config.secretHash)) {
      return refuse('proxy secret missing or wrong');
    }
    if (!forwardedHostMatches(first(request.headers['x-forwarded-host']), config.externalUrl)) {
      return refuse('X-Forwarded-Host is not the external URL host');
    }

    const now = Date.now();
    const token = verifyProxyToken(
      key,
      request.cookies[proxyCookieName(config.applicationId, config.externalUrl)],
      { purpose: 'session', tenantId: request.tenantId, applicationId: config.applicationId },
      now,
    );

    let result: ProxyIdentityResult = { status: 'signed-out' };
    if (token) {
      const cacheKey = `${config.applicationId}:${token.sessionId}:${token.userId}`;
      const hit = recall(cache.identities, cacheKey, now);
      if (hit !== undefined) {
        result = hit;
      } else {
        result = await request.db((tx) =>
          readProxyIdentity(tx, {
            applicationId: config.applicationId,
            sessionId: token.sessionId,
            userId: token.userId,
          }),
        );
        remember(cache.identities, cacheKey, result, now);
      }
    }

    if (result.status === 'ok') {
      return reply.status(200).headers(identityHeaders(config, result.identity)).send();
    }
    if (result.status === 'not-assigned') {
      return reply.status(403).send({ title: 'Not available to you', status: 403 });
    }

    const returnTo = proxyReturnPath(first(request.headers['x-forwarded-uri']), prefixOf(config));
    const signIn = `${config.externalUrl}${prefixOf(config)}/start?rd=${encodeURIComponent(returnTo)}`;
    reply.header('location', signIn);

    const method = (first(request.headers['x-forwarded-method']) ?? 'GET').toUpperCase();
    const fetchMode = first(request.headers['sec-fetch-mode']);
    const navigation =
      (method === 'GET' || method === 'HEAD') &&
      (request.headers.accept ?? '').includes('text/html') &&
      (fetchMode === undefined || fetchMode === 'navigate');
    return reply.status(redirect && navigation ? 302 : 401).send();
  }

  app.get('/:tenant/:id/verify', (request, reply) => verify(request, reply, false));
  app.get('/:tenant/:id/verify/redirect', (request, reply) => verify(request, reply, true));

  /**
   * Starts a sign-in, on the application's host.
   *
   * Sets the state cookie there and sends the browser to Syntra. An existing
   * cookie is reused, so two tabs signing in at once do not invalidate each
   * other.
   */
  app.get('/:tenant/:id/start', async (request, reply) => {
    const config = await loadConfig(request);
    const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }));
    const returnTo = proxyReturnPath((request.query as { rd?: unknown }).rd, prefixOf(config));

    const name = proxyStateCookieName(config.applicationId);
    const existing = request.cookies[name];
    let state: string;
    if (typeof existing === 'string' && /^[A-Za-z0-9_-]{20,100}$/.test(existing)) {
      state = browserBindingDigest(existing);
    } else {
      const fresh = newBrowserBinding();
      state = fresh.digest;
      reply.setCookie(name, fresh.nonce, { ...stateCookieOptions(config), maxAge: STATE_COOKIE_MAX_AGE_S });
    }

    const query = new URLSearchParams({ state, rd: returnTo });
    const base = tenantProtocolIdentity(tenant, options.publicUrl).base;
    return reply.redirect(`${base}${prefixOf(config)}/authorize?${query.toString()}`, 302);
  });

  /**
   * Decides the sign-in, on Syntra's host, where the Syntra session is.
   *
   * The same steps as a SAML or portal launch: a session, the assignment,
   * then `authorize()` for this application, so a sign-in policy rule that
   * names it is applied. Allowed, it is audited as `application.launch` and
   * the browser returns to the application's host with a code.
   */
  app.get(
    '/:tenant/:id/authorize',
    {
      ...authRateLimit(
        app,
        { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax },
        'forward-auth',
      ),
    },
    async (request, reply) => {
      const config = await loadConfig(request);
      const query = stateQuery.safeParse(request.query);
      if (!query.success) {
        throw new ProblemError(400, 'forward-auth-bad-request', 'Sign-in not started', 'Open the application again.');
      }
      const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }));
      assertProtocolHost(request, tenantProtocolIdentity(tenant, options.publicUrl));

      const returnTo = proxyReturnPath(query.data.rd, prefixOf(config));
      const self = `${prefixOf(config)}/authorize?${new URLSearchParams({
        state: query.data.state,
        rd: returnTo,
      }).toString()}`;

      const cookie = request.cookies[SESSION_COOKIE];
      const session = cookie ? await request.db((tx) => resolveSession(tx, cookie)) : null;
      if (!session) {
        return reply.redirect(`/login?next=${encodeURIComponent(self)}`, 302);
      }

      const assigned = await request.db((tx) => isApplicationAssigned(tx, session.userId, config.applicationId));
      if (!assigned) throw new ProblemError(403, 'not-assigned', 'Not available to you');

      const decision = await authorize(request.tenantId, {
        kind: 'primary',
        // The session id only: authorize() reads the factor off the row.
        principal: { kind: 'session', userId: session.userId, sessionId: session.sessionId },
        applicationId: config.applicationId,
        sourceIp: request.ip,
        client: clientFacts(request),
        relyingParty: tenantRelyingParty(tenant, options.publicUrl),
        // Entering an application never elevates.
        scope: 'portal',
      });
      if (decision.status === 'deny') throw new ProblemError(403, 'not-assigned', 'Not available to you');
      if (decision.status === 'challenge' || decision.status === 'enrol' || decision.status === 'renew') {
        return challengeRedirect(reply, decision, self);
      }

      const application = await request.db((tx) => findApplication(tx, config.applicationId));
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: session.userId,
          action: 'application.launch',
          targetType: 'Application',
          targetId: config.applicationId,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { slug: application?.slug ?? null, type: 'proxy', flow: 'forward-auth' },
        }),
      );

      const code = signProxyToken(key, {
        purpose: 'code',
        tenantId: request.tenantId,
        applicationId: config.applicationId,
        sessionId: session.sessionId,
        userId: session.userId,
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
        state: query.data.state,
        returnTo,
      });
      return reply.redirect(
        `${config.externalUrl}${prefixOf(config)}/callback?code=${encodeURIComponent(code)}`,
        302,
      );
    },
  );

  /**
   * Finishes a sign-in, on the application's host: sets its session cookie.
   *
   * The code is accepted only from the browser whose state cookie it was
   * issued against. Without that, a code is a link that signs whoever opens
   * it in to the application as somebody else.
   */
  app.get('/:tenant/:id/callback', async (request, reply) => {
    const config = await loadConfig(request);
    const code = verifyProxyToken(key, (request.query as { code?: string }).code, {
      purpose: 'code',
      tenantId: request.tenantId,
      applicationId: config.applicationId,
    });
    const stateName = proxyStateCookieName(config.applicationId);
    if (!code || !browserBindingMatches(request.cookies[stateName], code.state)) {
      throw new ProblemError(
        400,
        'forward-auth-sign-in-expired',
        'Sign-in not completed',
        'The sign-in expired or was started in another browser. Open the application again.',
      );
    }

    const lifetimeMs = config.sessionMinutes * 60_000;
    const token = signProxyToken(key, {
      purpose: 'session',
      tenantId: request.tenantId,
      applicationId: config.applicationId,
      sessionId: code.sessionId,
      userId: code.userId,
      expiresAt: new Date(Date.now() + lifetimeMs),
    });
    reply.setCookie(proxyCookieName(config.applicationId, config.externalUrl), token, {
      ...sessionCookieOptions(config),
      maxAge: config.sessionMinutes * 60,
    });
    reply.clearCookie(stateName, stateCookieOptions(config));
    // A path, so the browser stays on the host it is on.
    return reply.redirect(proxyReturnPath(code.returnTo, prefixOf(config)), 302);
  });

  /**
   * Ends the session on the application's host, and nothing else. The Syntra
   * session is ended in the portal.
   */
  app.get('/:tenant/:id/sign-out', async (request, reply) => {
    const config = await loadConfig(request);
    const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }));
    reply.clearCookie(proxyCookieName(config.applicationId, config.externalUrl), sessionCookieOptions(config));
    return reply.redirect(`${tenantProtocolIdentity(tenant, options.publicUrl).base}/`, 302);
  });
}

export interface AdminForwardAuthRouteOptions {
  publicUrl: string;
  cache: ForwardAuthCache;
}

/** A Proxy application's settings, in the console and the administration API. */
export async function registerAdminForwardAuthRoutes(
  app: FastifyInstance,
  options: AdminForwardAuthRouteOptions,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));
  const manage = { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) };
  const read = { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) };

  const requireProxyApplication = async (request: FastifyRequest, id: string) => {
    const application = await request.db((tx) => findApplication(tx, id));
    if (!application) throw new ProblemError(404, 'not-found', 'No such application');
    if (application.type !== 'proxy') {
      throw new ProblemError(409, 'wrong-application-type', 'That application is not a Proxy application');
    }
    return application;
  };

  async function response(
    request: FastifyRequest,
    config: ProxyConfigView,
    secret: string | null,
  ): Promise<ProxyConfigResponse> {
    const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }));
    const syntraUrl = tenantProtocolIdentity(tenant, options.publicUrl).base;
    const pathPrefix = forwardAuthPath(request.tenantId, config.applicationId);
    return {
      ...config,
      syntraUrl,
      pathPrefix,
      verifyUrl: `${syntraUrl}${pathPrefix}/verify`,
      verifyRedirectUrl: `${syntraUrl}${pathPrefix}/verify/redirect`,
      signOutUrl: `${config.externalUrl}${pathPrefix}/sign-out`,
      secretHeader: 'X-Syntra-Proxy-Secret',
      ...(secret === null ? {} : { secret }),
    };
  }

  app.get('/applications/:id/proxy', read, async (request) => {
    const { id } = idParam.parse(request.params);
    await requireProxyApplication(request, id);
    const config = await request.db((tx) => findProxyConfig(tx, id));
    if (!config) throw new ProblemError(404, 'not-found', 'Not configured');
    return response(request, config, null);
  });

  app.put('/applications/:id/proxy', manage, async (request) => {
    const { id } = idParam.parse(request.params);
    const body = proxyConfigRequest.parse(request.body);
    await requireProxyApplication(request, id);

    const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }));
    const syntra = new URL(tenantProtocolIdentity(tenant, options.publicUrl).base);

    const saved = await request.db(async (tx) => {
      const result = await upsertProxyConfig(tx, id, body).catch((err: unknown) => {
        if (err instanceof ProxyConfigError) {
          throw new ProblemError(422, 'invalid-proxy-config', 'Proxy settings not saved', err.message, {
            errors: [{ path: err.field, message: err.message }],
          });
        }
        throw err;
      });
      // The cookie and the callback belong to the application's host. On
      // Syntra's own host they would sit beside Syntra's session cookie.
      if (new URL(result.config.externalUrl).host === syntra.host) {
        throw new ProblemError(
          422,
          'invalid-proxy-config',
          'Proxy settings not saved',
          `${result.config.externalUrl} is the address of Syntra. Enter the address of the application.`,
          { errors: [{ path: 'externalUrl', message: 'This is the address of Syntra.' }] },
        );
      }
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action: 'access.proxy_configured',
        targetType: 'Application',
        targetId: id,
        outcome: 'success',
        sourceIp: request.ip,
        payload: { ...result.config, secretRotated: result.secret !== null },
      });
      return result;
    });

    options.cache.forgetApplication(id);
    return response(request, saved.config, saved.secret);
  });
}
