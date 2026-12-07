import type { FastifyInstance, FastifyRequest } from 'fastify';
import { prisma, withTenant, type TenantClient } from '@syntra/db';
import { isServerPath } from '@syntra/contracts';
import { ProblemError } from './problem-json.js';

declare module 'fastify' {
  interface FastifyRequest {
    tenantId: string;
    db<T>(fn: (tx: TenantClient) => Promise<T>): Promise<T>;
  }
  interface FastifyInstance {
    /** Drops this process's cached hostname resolutions. See `TENANT_HOST_TTL_MS`. */
    forgetTenantHosts(): void;
  }
}

/**
 * Routes that answer before a tenant is known.
 *
 * `/health/ready` is here for a reason worth writing down: it is what the
 * updater's automatic rollback hangs on, and it is polled with whatever Host
 * header curl happens to send on localhost. Left tenant-scoped it would 404
 * on an unrecognised host -- and a rollback gate that fails for the WRONG
 * reason rolls back every update, including the good ones.
 *
 * `/metrics` is here for the same reason and one of its own: every series it
 * reports is installation-wide rather than a tenant's, and it is scraped by a
 * machine pointed at an address -- `http://10.0.0.5:3000/metrics` -- which
 * resolves no tenant at all. Left scoped it answered 404 before the bearer
 * token was ever looked at, so the endpoint documented in operate.md could
 * not be scraped the documented way. Its own route opens the per-tenant
 * transactions it needs.
 *
 * `/api/openapi.json` is the published description of the administration
 * API. It is the same document for every tenant and contains nothing from
 * any of them, and a client generator is pointed at an address long before
 * anybody has set up the hostname a tenant resolves from.
 *
 * `/api/setup` creates the first tenant, so there is none to resolve. It
 * answers 404 by itself once any tenant exists (`routes/setup.ts`).
 */
const UNSCOPED_PATHS = new Set(['/health', '/health/ready', '/metrics', '/api/openapi.json', '/api/setup']);

/**
 * Resolves a tenant from the Host header, in three passes: the exact primary
 * domain, then any additional domain, then the leftmost label as a slug.
 *
 * There is deliberately no default tenant — an unrecognised host is a 404, not
 * a silent fallback that would let a request land in someone else's data.
 *
 * The middle pass exists because one hostname is not enough for a real
 * deployment. An instance is reached by IP while it is being set up and by a
 * DNS name once somebody points one at it, and both have to work across the
 * change — otherwise pointing a record at the server is a cutover with an
 * outage in the middle. `primaryDomain` cannot cover it: it is unique, and it
 * is the WebAuthn relying party, so there can only be one.
 *
 * Security keys still only work on the primary domain. That is not this
 * function's doing — a credential is bound to the relying party it was created
 * against, and arriving by another name means the browser will not offer it.
 */
async function lookupTenantId(hostname: string): Promise<string | null> {
  const slug = hostname.split('.')[0]!;
  // One query for the three passes; the order is applied to the rows. At most
  // one row per pass in practice: `primaryDomain` and `slug` are unique.
  const candidates = await prisma.tenant.findMany({
    where: {
      status: 'active',
      OR: [{ primaryDomain: hostname }, { additionalDomains: { has: hostname } }, { slug }],
    },
    select: { id: true, primaryDomain: true, additionalDomains: true, slug: true },
  });
  const match =
    candidates.find((t) => t.primaryDomain === hostname) ??
    candidates.find((t) => t.additionalDomains.includes(hostname)) ??
    candidates.find((t) => t.slug === slug);
  return match?.id ?? null;
}

/**
 * How long a resolved hostname is reused without asking the database.
 *
 * Every request resolves its tenant, static files included, so without this a
 * page load costs one tenant query per asset. Only successful resolutions are
 * kept, and only the id. The cost is staleness, per process: for up to this
 * long after a hostname is removed, a slug changes, or a tenant is suspended or
 * deleted, a process that resolved the hostname before keeps routing it to that
 * tenant. `PUT /tenant` and tenant deletion call `forgetTenantHosts` in the
 * process that served them; every other path, and every other API process,
 * catches up within the TTL.
 */
export const TENANT_HOST_TTL_MS = 5_000;

/** Bounded, because any `<slug>.<anything>` resolves and the Host header is the caller's. */
const TENANT_HOST_CACHE_MAX = 1_000;

export function tenantHostResolver(
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
) {
  const ttlMs = options.ttlMs ?? TENANT_HOST_TTL_MS;
  const maxEntries = options.maxEntries ?? TENANT_HOST_CACHE_MAX;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { tenantId: string; expiresAt: number }>();

  return {
    async resolve(host: string | undefined): Promise<string | null> {
      if (!host) return null;
      const hostname = host.split(':')[0]!.toLowerCase();

      const hit = cache.get(hostname);
      if (hit !== undefined && hit.expiresAt > now()) return hit.tenantId;
      cache.delete(hostname);

      const tenantId = await lookupTenantId(hostname);
      if (tenantId !== null && ttlMs > 0) {
        if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
        cache.set(hostname, { tenantId, expiresAt: now() + ttlMs });
      }
      return tenantId;
    },
    /** An active tenant by its own id, cached like a hostname. */
    async resolveId(id: string): Promise<string | null> {
      const cacheKey = `#${id.toLowerCase()}`;
      const hit = cache.get(cacheKey);
      if (hit !== undefined && hit.expiresAt > now()) return hit.tenantId;
      cache.delete(cacheKey);

      const tenant = await prisma.tenant.findFirst({
        where: { id: id.toLowerCase(), status: 'active' },
        select: { id: true },
      });
      if (tenant !== null && ttlMs > 0) {
        if (cache.size >= maxEntries) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, { tenantId: tenant.id, expiresAt: now() + ttlMs });
      }
      return tenant?.id ?? null;
    },
    forget(): void {
      cache.clear();
    },
  };
}

export interface TenantContextOptions {
  /**
   * The page a BROWSER is shown when no tenant answers for the hostname it
   * arrived on. Only set where this process also serves the application.
   *
   * The refusal itself does not change — an unrecognised host is a 404 either
   * way. What changes is who is being answered. `{"title":"Not Found"}` in the
   * address bar is true and useless, and the moment somebody sees it is
   * usually the moment after they pointed a DNS record here and before they
   * listed the name on the tenant. The page says that.
   */
  unknownHostPage?: (hostname: string) => string;
  /**
   * True while no tenant exists. Where this process serves the application,
   * the setup page and the files it loads are then served on any hostname:
   * a fresh install has no tenant for any hostname to resolve to.
   */
  setupPending?: () => Promise<boolean>;
}

/**
 * Forward-auth routes name their tenant in the path, and the hostname is not
 * consulted.
 *
 * A reverse proxy calls them at whatever address it reaches Syntra by, often
 * an internal one (`http://syntra-web/...`), and the browser reaches them on
 * the protected application's own host. Neither hostname is a tenant's. The
 * id is no credential: every one of those routes checks a proxy secret, a
 * signed cookie or the Syntra session before it answers. See
 * `routes/forward-auth.ts`.
 */
const TENANT_IN_PATH =
  /^\/api\/forward-auth\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//i;

/** The setup page itself, or a static file outside the server's own paths. */
function isSetupPageRequest(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const path = request.url.split('?')[0]!;
  return path === '/setup' || (!isServerPath(path) && /\.[A-Za-z0-9]+$/.test(path));
}

export function registerTenantContext(
  app: FastifyInstance,
  options: TenantContextOptions = {},
): void {
  const tenants = tenantHostResolver();
  app.decorate('forgetTenantHosts', () => tenants.forget());
  app.decorateRequest('tenantId', '');
  // Declared here so the property exists on every request; the real
  // implementation is bound per request in the hook below.
  app.decorateRequest('db', function () {
    throw new Error('request.db used before the tenant hook ran');
  } as FastifyRequest['db']);

  app.addHook('onRequest', async (request: FastifyRequest, reply) => {
    if (UNSCOPED_PATHS.has(request.url.split('?')[0]!)) return;

    const named = TENANT_IN_PATH.exec(request.url);
    const tenantId = named
      ? await tenants.resolveId(named[1]!)
      : await tenants.resolve(request.headers.host);
    if (!tenantId && options.setupPending && isSetupPageRequest(request) && (await options.setupPending())) {
      return;
    }
    if (!tenantId) {
      // A document request from a browser gets the explanation; everything
      // else gets the machine-readable refusal it can act on. `Accept` must
      // name text/html explicitly — `fetch` defaults to `*/*`, and answering
      // an API call with a page would turn a clear 404 into a parse error.
      const wantsPage =
        options.unknownHostPage &&
        request.method === 'GET' &&
        (request.headers.accept ?? '').includes('text/html');
      if (wantsPage) {
        const host = request.headers.host ?? '';
        return reply
          .status(404)
          .type('text/html; charset=utf-8')
          .send(options.unknownHostPage!(host.split(':')[0] ?? host));
      }
      throw new ProblemError(404, 'unknown-tenant', 'Unknown tenant');
    }

    request.tenantId = tenantId;
    request.db = <T>(fn: (tx: TenantClient) => Promise<T>) =>
      withTenant(tenantId, fn);
  });
}
