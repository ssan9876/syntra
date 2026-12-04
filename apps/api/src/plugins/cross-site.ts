import type { FastifyRequest } from 'fastify';
import { ProblemError } from './problem-json.js';
import { SESSION_COOKIE } from './require-session.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Paths that receive cross-site browser POSTs by design: SAML and WS-Fed
 * bindings, OIDC form_post and logout, and the federation ACS. SCIM is a
 * machine API with bearer tokens. Each of these checks its own message
 * (signature, state, nonce or token) instead of the browser's origin.
 */
export const CROSS_SITE_EXEMPT_PREFIXES = ['/saml', '/wsfed', '/federation', '/oidc', '/scim'] as const;

function exempt(url: string): boolean {
  const path = url.split('?')[0]!;
  return CROSS_SITE_EXEMPT_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

function carriesSession(request: FastifyRequest): boolean {
  const header = request.headers.cookie;
  if (header === undefined) return false;
  return header.split(';').some((part) => part.trim().startsWith(`${SESSION_COOKIE}=`));
}

/** Whether `origin` names the host the request was sent to. */
function sameHost(origin: string, host: string | undefined): boolean {
  if (host === undefined || origin === 'null') return false;
  try {
    const sent = new URL(origin);
    // Parsed against the origin's scheme, so `acme.example:443` and an
    // https origin without a port compare equal.
    return new URL(`${sent.protocol}//${host}`).host === sent.host;
  } catch {
    return false;
  }
}

/**
 * Refuses a state-changing request that carries the session cookie but was
 * sent by another site.
 *
 * Refused when `Sec-Fetch-Site` is `cross-site` or `same-site` (another
 * tenant's subdomain is same-site, and the session cookie is `SameSite=Lax`),
 * or when `Origin` names a different host than `Host`. A request with neither
 * header (a script, an old browser) is left to `SameSite`.
 */
export async function refuseCrossSiteWrites(request: FastifyRequest): Promise<void> {
  if (SAFE_METHODS.has(request.method)) return;
  if (exempt(request.url)) return;
  if (!carriesSession(request)) return;

  const fetchSite = request.headers['sec-fetch-site'];
  const origin = request.headers.origin;
  const crossSite = fetchSite === 'cross-site' || fetchSite === 'same-site';
  const foreignOrigin = origin !== undefined && !sameHost(origin, request.headers.host);
  if (!crossSite && !foreignOrigin) return;

  request.log.warn(
    { tenantId: request.tenantId, origin, secFetchSite: fetchSite, url: request.url.split('?')[0] },
    'request refused: sent from another site',
  );
  throw new ProblemError(
    403,
    'cross-site-request',
    'Request from another site',
    `Sent from ${origin ?? 'another site'}, not ${request.headers.host ?? 'this site'}. Make the change from the console.`,
  );
}
