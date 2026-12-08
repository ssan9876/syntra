import type { FastifyInstance } from 'fastify';
import { z, type ZodTypeAny } from 'zod';
import type { DescribedRoute } from './describe.js';

/**
 * The check that keeps a published response schema true.
 *
 * A `response` in a `<module>.openapi.ts` is written by hand, beside a handler
 * that returns whatever it returns. Nothing ties the two together at compile
 * time, so the test suite does it at run time: every successful JSON answer of
 * a described route is parsed with its schema, made strict all the way down.
 * A missing member, a wrong type and a member the schema does not name all
 * fail the test that provoked the answer.
 *
 * TEST-ONLY. `buildApp` takes it through `AppOptions.instrument`, which the
 * server never sets, so production registers no hook and parses nothing.
 */
export interface ResponseViolation {
  /** `GET /api/admin/roles/:id` — the Fastify pattern, as the descriptions key it. */
  route: string;
  /** `roles[0].createdAt: Invalid ISO datetime`, one per issue. */
  issues: string[];
}

const VIOLATIONS = Symbol.for('syntra.openapi.responseViolations');

/** The violations recorded in this process and not yet taken. */
export function takeResponseViolations(): ResponseViolation[] {
  const holder = globalThis as unknown as Record<symbol, ResponseViolation[] | undefined>;
  const taken = holder[VIOLATIONS] ?? [];
  holder[VIOLATIONS] = [];
  return taken;
}

function record(violation: ResponseViolation): void {
  const holder = globalThis as unknown as Record<symbol, ResponseViolation[] | undefined>;
  (holder[VIOLATIONS] ??= []).push(violation);
}

type Def = {
  type: string;
  shape?: Record<string, ZodTypeAny>;
  catchall?: ZodTypeAny;
  element?: ZodTypeAny;
  innerType?: ZodTypeAny;
  options?: ZodTypeAny[];
  keyType?: ZodTypeAny;
  valueType?: ZodTypeAny;
  items?: ZodTypeAny[];
  rest?: ZodTypeAny | null;
  getter?: () => ZodTypeAny;
};

/**
 * The same schema with every object closed: an unknown member is an issue.
 *
 * The published schemas stay open (`additionalProperties` unset) because a new
 * response member is a minor-version change a client must tolerate. The check
 * is stricter than the promise on purpose: a member the handler returns and
 * the schema does not name is a gap in the document.
 *
 * An object with a `catchall` keeps it, and an intersection is left as
 * written — two closed objects never intersect.
 */
export function deepStrict(schema: ZodTypeAny, seen = new Map<ZodTypeAny, ZodTypeAny>()): ZodTypeAny {
  const known = seen.get(schema);
  if (known) return known;
  const def = (schema as unknown as { _zod: { def: Def } })._zod.def;
  const keep = (built: ZodTypeAny): ZodTypeAny => {
    seen.set(schema, built);
    return built;
  };
  switch (def.type) {
    case 'object': {
      const shape: Record<string, ZodTypeAny> = {};
      for (const [key, value] of Object.entries(def.shape ?? {})) shape[key] = deepStrict(value, seen);
      const catchall = def.catchall as (ZodTypeAny & { _zod: { def: Def } }) | undefined;
      if (catchall && catchall._zod.def.type !== 'never' && catchall._zod.def.type !== 'unknown') {
        return keep(z.object(shape).catchall(deepStrict(catchall, seen)));
      }
      if (catchall && catchall._zod.def.type === 'unknown') return keep(z.looseObject(shape));
      return keep(z.strictObject(shape));
    }
    case 'array':
      return keep(z.array(deepStrict(def.element!, seen)));
    case 'optional':
      return keep(deepStrict(def.innerType!, seen).optional());
    case 'nullable':
      return keep(deepStrict(def.innerType!, seen).nullable());
    case 'readonly':
    case 'default':
    case 'nonoptional':
      return keep(deepStrict(def.innerType!, seen));
    case 'union':
      return keep(z.union(def.options!.map((option) => deepStrict(option, seen)) as [ZodTypeAny, ZodTypeAny]));
    case 'record':
      return keep(z.record(def.keyType as never, deepStrict(def.valueType!, seen)));
    case 'tuple': {
      const items = def.items!.map((item) => deepStrict(item, seen)) as [ZodTypeAny];
      return keep(def.rest ? z.tuple(items, deepStrict(def.rest, seen)) : z.tuple(items));
    }
    case 'lazy': {
      const getter = def.getter!;
      return keep(z.lazy(() => deepStrict(getter(), seen)));
    }
    default:
      return schema;
  }
}

function formatPath(path: PropertyKey[]): string {
  let out = '';
  for (const step of path) {
    out += typeof step === 'number' ? `[${step}]` : out === '' ? String(step) : `.${String(step)}`;
  }
  return out === '' ? '(body)' : out;
}

/** What is wrong with `body` as an answer described by `schema`; empty when nothing is. */
export function responseIssues(schema: ZodTypeAny, body: unknown): string[] {
  const parsed = deepStrict(schema).safeParse(body);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => {
    if (issue.code === 'unrecognized_keys') {
      const at = formatPath(issue.path);
      return `${at}: not in the schema: ${issue.keys.join(', ')}`;
    }
    return `${formatPath(issue.path)}: ${issue.message}`;
  });
}

/**
 * Checks every successful JSON answer of a described route against its schema.
 *
 * Must run on the root instance before any route is registered, as
 * `AppOptions.instrument` does: a plugin copies its parent's hooks when it is
 * registered, so a hook added later reaches none of them.
 */
export function checkResponses(app: FastifyInstance, descriptions: readonly DescribedRoute[]): void {
  const described = new Map<string, { schema: ZodTypeAny; status: number; strict?: ZodTypeAny }>();
  for (const route of descriptions) {
    if (route.response === undefined || (route.produces && route.produces !== 'application/json')) continue;
    described.set(`${route.method} ${route.url}`, { schema: route.response, status: route.status ?? 200 });
  }

  app.addHook('onSend', async (request, reply, payload) => {
    const key = `${request.method} ${request.routeOptions.url}`;
    const entry = described.get(key);
    // Only the described success: a `202` held change and every problem have
    // their own published shape.
    if (entry === undefined || reply.statusCode !== entry.status || typeof payload !== 'string') return payload;
    let body: unknown;
    try {
      body = JSON.parse(payload);
    } catch {
      record({ route: key, issues: ['(body): not JSON'] });
      return payload;
    }
    entry.strict ??= deepStrict(entry.schema);
    const issues = responseIssues(entry.strict, body);
    if (issues.length > 0) record({ route: key, issues });
    return payload;
  });
}
