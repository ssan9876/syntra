import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  authorize,
  evaluateNegotiate,
  kerberosEnabled,
  loadKerberosForSignIn,
  loadPolicy,
  recordEvent,
  rememberKerberosAuthenticator,
  resolveKerberosPrincipal,
  type MasterKeyProvider,
} from '@syntra/core';
import { acceptNegotiate, type ServiceKey } from '@syntra/protocols';
import { authRateLimit } from '../plugins/rate-limit.js';
import { clientFacts } from '../plugins/client-facts.js';
import { safeReturnTo } from './federation.js';
import { tenantRelyingParty } from './relying-party.js';
import { challengeRedirect, issueSession } from './session-reply.js';

export interface KerberosRouteOptions {
  publicUrl: string;
  keyProvider: MasterKeyProvider;
  authRateLimitMax: number;
  authRateLimitTenantMax: number;
}

/**
 * Set when the browser is asked for a ticket. While it is present the sign-in
 * page does not ask again, so a browser that cannot answer, or whose answer
 * is refused, is asked once and then left on the ordinary sign-in page. It
 * also keeps a person who just signed out from being signed straight back in.
 */
export const KERBEROS_TRIED_COOKIE = 'syntra_kerberos_tried';
const TRIED_SECONDS = 10 * 60;

/** Where every unsuccessful path ends: the ordinary sign-in page, told not to try again. */
function fallbackUrl(returnTo: string): string {
  return `/login?next=${encodeURIComponent(returnTo)}&windows=0`;
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Windows sign-in: Kerberos through SPNEGO (RFC 4559).
 *
 * The sign-in page asks `/available` and, when the answer is yes, navigates
 * the browser to `/start` once. `/start` answers 401 `WWW-Authenticate:
 * Negotiate`; a browser holding a ticket for this site retries with it, and
 * one that does not shows the 401 page, which sends it straight back to the
 * sign-in page. A ticket that verifies and maps to one directory account is a
 * first factor, and `authorize()` decides the rest, exactly as for a password.
 * Every refusal goes back to the sign-in page without a second challenge.
 */
export async function registerKerberosRoutes(
  app: FastifyInstance,
  options: KerberosRouteOptions,
): Promise<void> {
  const rateLimited = authRateLimit(
    app,
    { perAddress: options.authRateLimitMax, perTenant: options.authRateLimitTenantMax },
    'kerberos',
  );

  /** Whether this request should be asked for a ticket at all. */
  const shouldTry = async (request: FastifyRequest): Promise<{ ruleName: string } | null> => {
    const facts = clientFacts(request);
    return request.db(async (tx) => {
      if (!(await kerberosEnabled(tx))) return null;
      const { negotiate } = await loadPolicy(tx);
      const decision = evaluateNegotiate(negotiate, {
        // The sign-in page does not know which application sent the person
        // there, so a rule limited to applications never matches here.
        applicationId: null,
        sourceIp: request.ip,
        userAgent: facts.userAgent ?? null,
        countryHeader: facts.countryHeader ?? null,
        now: new Date(),
      });
      return decision ? { ruleName: decision.ruleName } : null;
    });
  };

  /**
   * What the sign-in page asks before navigating to `/start`. No credential
   * is read and nothing is recorded; the answer is the same for everybody
   * from the same network.
   */
  app.get('/available', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    if (request.cookies[KERBEROS_TRIED_COOKIE]) return { available: false };
    return { available: (await shouldTry(request)) !== null };
  });

  app.get('/start', rateLimited, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const query = request.query as Record<string, unknown>;
    const returnTo = safeReturnTo(query.next);
    const fallback = fallbackUrl(returnTo);

    const rule = await shouldTry(request);
    if (!rule) return reply.redirect(fallback, 302);

    // On every attempt, answered or not: one automatic try per ten minutes.
    reply.setCookie(KERBEROS_TRIED_COOKIE, '1', {
      httpOnly: true,
      sameSite: 'lax',
      secure: request.server.cookieSecure,
      path: '/api/auth/kerberos',
      maxAge: TRIED_SECONDS,
    });

    const header = request.headers.authorization;
    if (typeof header !== 'string' || !/^Negotiate\s+\S/i.test(header)) {
      // A browser that has no ticket for this site renders this body, and
      // the refresh takes it back to the sign-in page at once.
      const target = escapeHtml(fallback);
      return reply
        .status(401)
        .header('www-authenticate', 'Negotiate')
        .type('text/html; charset=utf-8')
        .send(
          `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>Sign in</title></head>` +
            `<body><p><a href="${target}">Continue to sign in</a></p></body></html>`,
        );
    }

    const refuse = async (reason: string, detail: string, extra: Record<string, unknown> = {}, userId: string | null = null) => {
      request.log.warn({ tenantId: request.tenantId, reason, ...extra }, `kerberos sign-in refused: ${detail}`);
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: userId,
          action: 'auth.login',
          targetType: 'User',
          targetId: userId,
          outcome: 'failure',
          sourceIp: request.ip,
          payload: { method: 'kerberos', principal: 'kerberos', reason, detail, ...extra },
        }),
      );
      return reply.redirect(fallback, 302);
    };

    // Network and vault work, outside every transaction.
    const loaded = await loadKerberosForSignIn(request.tenantId, options.keyProvider);
    if (!loaded) return refuse('not_configured', 'Windows sign-in has no keys.');
    const { settings, keys } = loaded;

    const result = await acceptNegotiate(header.replace(/^Negotiate\s+/i, '').trim(), {
      realm: settings.realm,
      servicePrincipal: settings.servicePrincipal,
      keys: keys.filter((k): k is ServiceKey => k.etype === 17 || k.etype === 18),
      now: new Date(),
      remember: ({ key, expiresAt }) => rememberKerberosAuthenticator(request.tenantId, key, expiresAt),
    });
    if (!result.ok) return refuse(result.reason, result.message);

    const kerberosPrincipal = `${result.client.name.join('/')}@${result.client.realm}`;
    const mapping = await request.db((tx) => resolveKerberosPrincipal(tx, settings, result.client));
    if (!mapping.ok) {
      return refuse(mapping.reason, mapping.detail, { kerberosPrincipal });
    }

    const tenant = await request.db((tx) => tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }));
    // THE CHOKEPOINT. The ticket identified the person; whether they may
    // have a session, and whether a second factor is still needed, is
    // decided here like for a password.
    const decision = await authorize(request.tenantId, {
      kind: 'primary',
      principal: { kind: 'kerberos', userId: mapping.userId, kerberosPrincipal },
      applicationId: null,
      sourceIp: request.ip,
      client: clientFacts(request),
      relyingParty: tenantRelyingParty(tenant, options.publicUrl),
      scope: 'portal',
    });

    if (result.responseToken) {
      reply.header('www-authenticate', `Negotiate ${result.responseToken.toString('base64')}`);
    }
    if (decision.status === 'deny') {
      // authorize() recorded why.
      request.log.warn({ tenantId: request.tenantId, reason: decision.reason }, 'kerberos sign-in denied by policy');
      return reply.redirect(fallback, 302);
    }
    if (decision.status === 'challenge' || decision.status === 'enrol' || decision.status === 'renew') {
      return challengeRedirect(reply, decision, returnTo);
    }
    await issueSession(request, reply, decision);
    return reply.redirect(returnTo, 302);
  });
}

