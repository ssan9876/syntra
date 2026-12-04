import type { FastifyInstance, FastifyReply } from 'fastify';
import type { DescribedRoute, RouteDeprecation } from './describe.js';
import { toOpenApiPath } from './document.js';

/**
 * The deprecation policy's runtime half: a deprecated operation SAYS so, on
 * every response, not only in a document a client may never reread.
 *
 * `Deprecation` is RFC 9745's structured date (`@<unix seconds>`), `Sunset` is
 * RFC 8594's HTTP-date, and `Link` names the successor when there is one.
 * Generic HTTP tooling — API gateways, client middleware, log alerts — knows
 * these headers already, which is the point of using them rather than a
 * header of our own.
 *
 * `onSend` so the headers go on EVERY answer, including a problem: a caller
 * whose deprecated request is failing is the caller most likely to be reading
 * the response closely. Keyed on the route PATTERN Fastify matched, never the
 * URL, so `/users/123` finds the `/users/:id` entry.
 */
export function registerDeprecationHeaders(
  app: FastifyInstance,
  descriptions: readonly DescribedRoute[],
): void {
  const deprecated = new Map<string, RouteDeprecation>();
  for (const route of descriptions) {
    if (route.deprecated) deprecated.set(`${route.method} ${route.url}`, route.deprecated);
  }
  // Nothing is deprecated today; a hook that can never match is not worth a
  // function call on every response.
  if (deprecated.size === 0) return;

  app.addHook('onSend', async (request, reply) => {
    const entry = deprecated.get(`${request.method} ${request.routeOptions.url}`);
    if (entry === undefined) return;
    for (const [name, value] of Object.entries(deprecationHeaders(entry))) {
      reply.header(name, value);
    }
  });
}

/** The headers a deprecated operation answers with. Pure, for the tests. */
export function deprecationHeaders(entry: RouteDeprecation): Record<string, string> {
  const headers: Record<string, string> = {
    deprecation: `@${Math.floor(Date.parse(`${entry.since}T00:00:00Z`) / 1000)}`,
    sunset: new Date(`${entry.sunset}T00:00:00Z`).toUTCString(),
  };
  if (entry.replacement !== undefined) {
    // As a URI template (`{id}`), the form the published document uses.
    const path = toOpenApiPath(entry.replacement.slice(entry.replacement.indexOf(' ') + 1));
    headers.link = `<${path}>; rel="successor-version"`;
  }
  return headers;
}

/** A deprecated request FIELD on an operation that is not itself deprecated. */
export interface FieldDeprecation {
  field: string;
  replacement: string;
  /** `YYYY-MM-DD` (UTC). */
  since: string;
  /** `YYYY-MM-DD` (UTC). */
  sunset: string;
}

/** The deprecated fields a request body actually carries, top level only. */
export function deprecatedFieldsIn(
  body: unknown,
  fields: readonly FieldDeprecation[],
): FieldDeprecation[] {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return [];
  return fields.filter((entry) => Object.prototype.hasOwnProperty.call(body, entry.field));
}

/**
 * The same `Deprecation` and `Sunset` headers a deprecated operation sends,
 * for a request that used a deprecated field. Only when one was used, so a
 * caller already on the new fields hears nothing. With several, the earliest
 * sunset wins: it is the first date something this caller sends may stop
 * working.
 */
export function fieldDeprecationHeaders(
  used: readonly FieldDeprecation[],
): Record<string, string> {
  if (used.length === 0) return {};
  const first = <K extends 'since' | 'sunset'>(key: K) =>
    used.map((entry) => entry[key]).sort()[0]!;
  return {
    ...deprecationHeaders({ since: first('since'), sunset: first('sunset') }),
    // RFC 9745 leaves room for a human-readable pointer; this names the
    // fields, since the operation itself is not the thing going away.
    'x-syntra-deprecated-fields': used
      .map((entry) => `${entry.field}; use ${entry.replacement}`)
      .join(', '),
  };
}

/**
 * Sets those headers on this reply when the body used a deprecated field.
 * Called before the body is parsed, so a refusal carries them too.
 */
export function announceDeprecatedFields(
  reply: FastifyReply,
  body: unknown,
  fields: readonly FieldDeprecation[],
): void {
  for (const [name, value] of Object.entries(
    fieldDeprecationHeaders(deprecatedFieldsIn(body, fields)),
  )) {
    reply.header(name, value);
  }
}

/**
 * Whether a deprecation honours the six-month notice docs/configure.md (The administration API)
 * promises. Checked by `openapi.test.ts`, so a shorter one cannot merge.
 */
export function honoursNoticePeriod(entry: RouteDeprecation): boolean {
  const since = new Date(`${entry.since}T00:00:00Z`);
  const earliest = new Date(since);
  earliest.setUTCMonth(earliest.getUTCMonth() + 6);
  return new Date(`${entry.sunset}T00:00:00Z`).getTime() >= earliest.getTime();
}
