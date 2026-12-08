import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { loadConfig, memoryTransport } from '@syntra/core';
import { buildApp } from '../app.js';
import { routeRefusesTokens } from '../plugins/bearer-token.js';
import { pageQuery } from '../routes/admin/list-query.js';
import { ADMIN_ROUTE_DESCRIPTIONS, PUBLIC_ROUTE_DESCRIPTIONS, ROUTE_DESCRIPTIONS } from './descriptions.js';
import { deprecationHeaders, honoursNoticePeriod, registerDeprecationHeaders } from './deprecation.js';
import { markFields, operationId, PAGE_ROWS, toOpenApiPath } from './document.js';
import { RESPONSE_UNDESCRIBED } from './undescribed-responses.js';
import { toJsonSchema } from './json-schema.js';
import { OPENAPI_PATH } from './route.js';

/**
 * ADMIN ROUTES DELIBERATELY LEFT OUT OF THE PUBLISHED DESCRIPTION.
 *
 * `'METHOD /api/admin/…'`, exactly as Fastify registered it, each with the
 * reason it is not part of the published contract. Empty today: every
 * administration route — including the ones a token is refused at, which are
 * published as session-only so an integrator can see they exist and why they
 * cannot call them — is described.
 *
 * An entry here is a DECISION, and it is reviewed like one: "not documented
 * yet" is not a reason, it is the failure this test exists to catch. Good
 * reasons are narrow — a route that exists only to serve the console's own
 * rendering and is expected to change with it, say, and which the README's
 * stability promise must therefore not cover. The test below also fails if an
 * entry names a route that no longer exists or that has since been described,
 * so the list cannot quietly outlive its reasons.
 */
const UNDESCRIBED_ADMIN_ROUTES: ReadonlyMap<string, string> = new Map<string, string>([]);

/**
 * Built exactly as `pnpm openapi:generate` builds it — placeholder
 * configuration, no database — because what is being tested is the
 * registration-time route table, and that is the same in every environment.
 */
let app: FastifyInstance;
let document: {
  openapi: string;
  paths: Record<string, Record<string, Record<string, unknown>>>;
  components: Record<string, Record<string, unknown>>;
};

beforeAll(async () => {
  const config = loadConfig({
    DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
    PORT: '3000',
    PUBLIC_URL: 'https://syntra.example.com',
    SESSION_SECRET: 'x'.repeat(32),
    MASTER_KEY: Buffer.alloc(32, 0).toString('base64'),
    SMTP_URL: 'smtp://127.0.0.1:1',
    // As in generate.ts: the document route is rate-limited, and the default
    // store counts in Postgres, which this test does not need.
    RATE_LIMIT_STORE: 'memory',
  });
  app = await buildApp(config, { logger: false, transport: memoryTransport() });
  await app.ready();
  const response = await app.inject({ method: 'GET', url: OPENAPI_PATH });
  document = response.json();
});

afterAll(async () => {
  await app.close();
});

const key = (route: { method: string; url: string }) => `${route.method} ${route.url}`;

describe('route coverage', () => {
  it('describes every registered /api/admin route that is not deliberately excluded', () => {
    const described = new Set(ADMIN_ROUTE_DESCRIPTIONS.map(key));
    const missing = app.routeCatalog
      .filter((route) => route.url.startsWith('/api/admin/'))
      .map(key)
      .filter((route) => !described.has(route) && !UNDESCRIBED_ADMIN_ROUTES.has(route));
    // The list IS the message: it names the routes to describe in the
    // sibling `<module>.openapi.ts`, which is the fix.
    expect(missing).toEqual([]);
  });

  it('describes no route that does not exist', () => {
    const registered = new Set(app.routeCatalog.map(key));
    const stale = ROUTE_DESCRIPTIONS.map(key).filter((route) => !registered.has(route));
    expect(stale).toEqual([]);
  });

  it('describes each route once', () => {
    const keys = ROUTE_DESCRIPTIONS.map(key);
    expect(keys.filter((route, index) => keys.indexOf(route) !== index)).toEqual([]);
  });

  it('keeps the exclusion list honest: every entry exists, is undescribed, and says why', () => {
    const registered = new Set(app.routeCatalog.map(key));
    const described = new Set(ADMIN_ROUTE_DESCRIPTIONS.map(key));
    for (const [route, reason] of UNDESCRIBED_ADMIN_ROUTES) {
      expect(registered.has(route), `${route} is excluded but not registered`).toBe(true);
      expect(described.has(route), `${route} is excluded but also described`).toBe(false);
      expect(reason.trim().length, `${route} is excluded without a reason`).toBeGreaterThan(20);
    }
  });

  it('publishes every route a machine token may call', () => {
    const published = new Set(
      Object.entries(document.paths).flatMap(([path, methods]) =>
        Object.keys(methods).map((method) => `${method.toUpperCase()} ${path}`),
      ),
    );
    const tokenCallable = app.routeCatalog.filter(
      (route) => route.url.startsWith('/api/admin/') && route.tokenAllowed,
    );
    // Sanity: the table was captured at all, and is the size of the API.
    expect(tokenCallable.length).toBeGreaterThan(250);
    const unpublished = tokenCallable
      .filter((route) => !UNDESCRIBED_ADMIN_ROUTES.has(key(route)))
      .map((route) => `${route.method} ${toOpenApiPath(route.url)}`)
      .filter((route) => !published.has(route));
    expect(unpublished).toEqual([]);
  });

  it('gives every description a one-line summary', () => {
    for (const route of ROUTE_DESCRIPTIONS) {
      expect(route.summary.trim(), key(route)).not.toBe('');
      expect(route.summary, key(route)).not.toMatch(/TODO|\n|\.$/);
      expect(route.summary.length, key(route)).toBeLessThanOrEqual(90);
    }
  });

  it('describes the response body of every JSON operation that is not listed as undescribed', () => {
    const undescribed = ROUTE_DESCRIPTIONS.filter(
      (route) =>
        route.response === undefined &&
        route.status !== 204 &&
        (route.produces === undefined || route.produces === 'application/json') &&
        // A paged list with no schema still publishes its envelope.
        typeof PAGE_ROWS[key(route)] !== 'string',
    ).map(key);
    // Both ways: a new route needs a `response`, and a route that got one
    // leaves the list.
    expect(undescribed.sort()).toEqual([...RESPONSE_UNDESCRIBED].sort());
  });
});

describe('the document', () => {
  it('is OpenAPI 3.1, served without a session or a tenant host', async () => {
    // No cookie, no token, and no Host a tenant resolves from.
    const response = await app.inject({
      method: 'GET',
      url: OPENAPI_PATH,
      headers: { host: 'nobody.invalid' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(document.openapi).toBe('3.1.0');
  });

  it('names the permission of every operation, derived from the guard that checks it', () => {
    // Routes with no route-level guard, named one at a time. The export
    // center's permission depends on the export's KIND (audit.read for the
    // audit log, govern.read + govern.export for Governance access), so the
    // service checks it at request, generation and every download, and a
    // caller only ever sees their own exports unless they hold tenant.manage.
    const unguarded = new Set([
      'post /api/admin/exports',
      'get /api/admin/exports',
      'get /api/admin/exports/{id}',
      'get /api/admin/exports/{id}/download',
      'post /api/admin/exports/{id}/revoke',
      // Built-in reports, for the export center's reason: what a report needs
      // depends on WHICH report (govern.read for the Governance reports,
      // audit.read for sign-in failures), checked in Core per report. The time
      // zone setting checks tenant.manage in the handler.
      'get /api/admin/reports',
      'get /api/admin/reports/options',
      'post /api/admin/reports/run',
      'post /api/admin/reports/download',
      'get /api/admin/reports/results/{id}',
      'get /api/admin/reports/schedules',
      'post /api/admin/reports/schedules',
      'put /api/admin/reports/schedules/{id}',
      'delete /api/admin/reports/schedules/{id}',
      'put /api/admin/reports/settings',
      // A credential rotation needs provision.manage for a target and
      // sync.manage for a source, checked in the handler against the system
      // the rotation belongs to.
      'post /api/admin/credentials/rotations',
      'post /api/admin/credentials/rotations/{id}/verify',
      'post /api/admin/credentials/rotations/{id}/cutover',
      'post /api/admin/credentials/rotations/{id}/complete',
      'post /api/admin/credentials/rotations/{id}/rollback',
      'post /api/admin/credentials/rotations/{id}/cancel',
      // The break-glass banner: every administrator's console shows an
      // emergency activation, whatever permissions they hold.
      'get /api/admin/break-glass/status',
      // The attention banner, on every console page for every administrator.
      // Each section is read only when the caller holds the permission for
      // what it lists (provision.read; an approver permission for change
      // requests), and is null otherwise.
      'get /api/admin/attention/summary',
      // The restore banner: a restore holds every tenant, so every
      // administrator sees why their scheduled runs stopped. Resuming is
      // guarded by deployment.manage.
      'get /api/admin/restore-hold',
      // A held change, read by the account that requested it and nobody
      // else: the handler scopes the read to the caller.
      'get /api/admin/change-requests/{id}',
      'get /api/admin/change-requests',
      // The caller's own account, tenant, credential and permissions.
      'get /api/admin/whoami',
    ]);
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        if (unguarded.has(`${method} ${path}`)) continue;
        // Unauthenticated by design, and published as such -- see below.
        if (operation['x-syntra-public'] === true) continue;
        const permissions = operation['x-syntra-permission'] as string[];
        expect(permissions.length, `${method} ${path}`).toBeGreaterThan(0);
        for (const permission of permissions) expect(permission).toMatch(/^[a-z]+(\.[a-z_]+)+$/);
      }
    }
    // One spot check against a guard that is known: role administration is
    // rbac.manage, and nothing else.
    expect(document.paths['/api/admin/roles']!.get!['x-syntra-permission']).toEqual(['rbac.manage']);
  });

  it('offers only the session cookie where a token is refused, and both elsewhere', () => {
    for (const route of app.routeCatalog.filter((r) => r.url.startsWith('/api/admin/'))) {
      const operation = document.paths[toOpenApiPath(route.url)]?.[route.method.toLowerCase()];
      if (operation === undefined) continue;
      const refused = routeRefusesTokens(route.url, route.method);
      expect(operation['x-syntra-token-allowed'], key(route)).toBe(!refused);
      expect(operation.security, key(route)).toEqual(
        refused ? [{ sessionCookie: [] }] : [{ bearerToken: [] }, { sessionCookie: [] }],
      );
    }
    // The minting route is the one that must never read as token-callable.
    expect(
      document.paths['/api/admin/users/{id}/tokens']!.post!['x-syntra-token-allowed'],
    ).toBe(false);
    // So is hard-deleting a person -- and ONLY deleting: reading the same
    // path stays open to an integration.
    expect(document.paths['/api/admin/persons/{id}']!.delete!['x-syntra-token-allowed']).toBe(false);
    expect(document.paths['/api/admin/persons/{id}']!.get!['x-syntra-token-allowed']).toBe(true);
    // Deleting an application is open to a token that names access.delete.
    expect(document.paths['/api/admin/applications/{id}']!.delete!['x-syntra-token-allowed']).toBe(true);
    // So is sending somebody's one-time password link.
    expect(
      document.paths['/api/admin/targets/{id}/accounts/{personId}/send-login-info']!.post![
        'x-syntra-token-allowed'
      ],
    ).toBe(false);
  });

  it('publishes the unauthenticated routes with no security requirement, and only those', () => {
    const publicKeys = new Set(
      PUBLIC_ROUTE_DESCRIPTIONS.map((route) => `${route.method.toLowerCase()} ${toOpenApiPath(route.url)}`),
    );
    expect(publicKeys.size).toBeGreaterThan(0);
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const isPublic = publicKeys.has(`${method} ${path}`);
        expect(operation['x-syntra-public'] === true, `${method} ${path}`).toBe(isPublic);
        if (isPublic) {
          // A client generator must not attach a credential to these, and they
          // never answer 401 or 403.
          expect(operation.security, `${method} ${path}`).toEqual([]);
          expect(operation.responses, `${method} ${path}`).not.toHaveProperty('401');
        }
      }
    }
  });

  it('has unique operation ids', () => {
    const ids = Object.values(document.paths).flatMap((methods) =>
      Object.values(methods).map((operation) => operation.operationId as string),
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(operationId('GET', '/api/admin/roles/:id/assignments')).toBe('getRolesByIdAssignments');
  });

  it('declares every path parameter and resolves every $ref', () => {
    const text = JSON.stringify(document);
    for (const [, section, name] of text.matchAll(/"#\/components\/(\w+)\/(\w+)"/g)) {
      expect(document.components[section!]?.[name!], `${section}/${name}`).toBeDefined();
    }
    for (const [path, methods] of Object.entries(document.paths)) {
      const names = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
      for (const operation of Object.values(methods)) {
        const declared = ((operation.parameters as { in: string; name: string }[] | undefined) ?? [])
          .filter((parameter) => parameter.in === 'path')
          .map((parameter) => parameter.name);
        expect(declared, path).toEqual(names);
      }
    }
  });

  it('publishes the paging parameters of a paged list, bounded as the server bounds them', () => {
    const users = document.paths['/api/admin/users']!.get!;
    expect(users['x-syntra-paginated']).toBe(true);
    // The rows are under the key the route returns, not a shared `rows`.
    const page = (users.responses as Record<string, { content: Record<string, { schema: { required: string[] } }> }>)['200']!
      .content['application/json']!.schema;
    expect(page.required).toEqual(['users', 'total', 'page', 'pageSize']);
    const parameters = users.parameters as { name: string; schema: Record<string, unknown> }[];
    expect(parameters.find((p) => p.name === 'pageSize')?.schema).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 200,
    });
  });

  it('describes errors as problem+json', () => {
    const operation = document.paths['/api/admin/roles']!.post!;
    expect((operation.responses as Record<string, unknown>)['403']).toEqual({
      $ref: '#/components/responses/Forbidden',
    });
    expect(document.components.schemas!.Problem).toMatchObject({
      required: ['type', 'title', 'status'],
    });
  });

  it('contains nothing from a tenant, the deployment, or the clock', () => {
    const text = JSON.stringify(document);
    // The placeholder configuration the document was built with must not
    // leak into it: none of it is an input.
    expect(text).not.toContain('unused@127.0.0.1');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
  });
});

/**
 * What an infrastructure-as-code client (the Terraform provider, see
 * docs/api-terraform-readiness.md) needs from each resource it manages:
 * create, read by id, update and delete, with ids and server-set fields
 * published as such. `null` means the resource has no such operation.
 */
const MANAGED_RESOURCES: Record<
  string,
  { create: string; read: string; update: string | null; delete: string | null }
> = {
  application: {
    create: 'post /api/admin/applications',
    read: 'get /api/admin/applications/{id}',
    update: 'put /api/admin/applications/{id}',
    delete: 'delete /api/admin/applications/{id}',
  },
  application_saml: {
    create: 'put /api/admin/applications/{id}/saml',
    read: 'get /api/admin/applications/{id}/saml',
    update: 'put /api/admin/applications/{id}/saml',
    // Removed with its application.
    delete: null,
  },
  application_oidc: {
    create: 'put /api/admin/applications/{id}/oidc',
    read: 'get /api/admin/applications/{id}/oidc',
    update: 'put /api/admin/applications/{id}/oidc',
    delete: null,
  },
  application_claim_mapping: {
    create: 'post /api/admin/applications/{id}/claims',
    read: 'get /api/admin/applications/{id}/claims/{claimId}',
    // No update: every attribute forces a replacement.
    update: null,
    delete: 'delete /api/admin/applications/{id}/claims/{claimId}',
  },
  application_assignment: {
    create: 'post /api/admin/applications/{id}/assignments',
    read: 'get /api/admin/applications/{id}/assignments/{assignmentId}',
    update: null,
    delete: 'delete /api/admin/applications/{id}/assignments/{assignmentId}',
  },
  group: {
    create: 'post /api/admin/groups',
    read: 'get /api/admin/groups/{id}',
    update: 'patch /api/admin/groups/{id}',
    // Groups are deactivated, never deleted; an inactive group holds no name.
    delete: 'post /api/admin/groups/{id}/deactivate',
  },
  group_membership_rule: {
    create: 'put /api/admin/groups/{id}/rule',
    read: 'get /api/admin/groups/{id}',
    update: 'put /api/admin/groups/{id}/rule',
    // `PUT` with `rule: null`.
    delete: 'put /api/admin/groups/{id}/rule',
  },
  org_unit: {
    create: 'post /api/admin/org-units',
    read: 'get /api/admin/org-units/{id}',
    update: 'patch /api/admin/org-units/{id}',
    delete: 'delete /api/admin/org-units/{id}',
  },
  webhook_endpoint: {
    create: 'post /api/admin/webhooks',
    read: 'get /api/admin/webhooks/{id}',
    update: 'put /api/admin/webhooks/{id}',
    delete: 'delete /api/admin/webhooks/{id}',
  },
  product: {
    create: 'post /api/admin/automate/products',
    read: 'get /api/admin/automate/products/{id}',
    update: 'put /api/admin/automate/products/{id}',
    // Retired (`status: retired`), never deleted; a retired product holds no slug.
    delete: 'put /api/admin/automate/products/{id}',
  },
  target_system: {
    create: 'post /api/admin/targets',
    read: 'get /api/admin/targets/{id}',
    update: 'patch /api/admin/targets/{id}',
    delete: 'delete /api/admin/targets/{id}',
  },
};

type Schema = Record<string, unknown> & { properties?: Record<string, Schema> };

function operationAt(key: string): Record<string, unknown> {
  const [method, path] = key.split(' ') as [string, string];
  const found = document.paths[path]?.[method];
  expect(found, key).toBeDefined();
  return found!;
}

function successSchema(key: string): Schema {
  const responses = operationAt(key).responses as Record<string, { content?: Record<string, { schema: Schema }> }>;
  const success = Object.entries(responses).find(([status]) => /^20[01]$/.test(status))?.[1];
  const schema = success?.content?.['application/json']?.schema;
  expect(schema, `${key} publishes no response schema`).toBeDefined();
  return schema!;
}

function requestSchema(key: string): Schema {
  const body = operationAt(key).requestBody as { content: Record<string, { schema: Schema }> };
  return body.content['application/json']!.schema;
}

describe('what a Terraform provider needs', () => {
  it('publishes create, read by id, update and delete for every managed resource', () => {
    for (const [name, operations] of Object.entries(MANAGED_RESOURCES)) {
      for (const key of Object.values(operations)) {
        if (key !== null) expect(operationAt(key), `${name}: ${key}`).toBeDefined();
      }
      // Every read answers with a schema, and that schema has the id, marked
      // as the server's.
      const read = successSchema(operations.read);
      const id = read.properties?.id ?? read.properties?.group?.properties?.id;
      if (name !== 'group_membership_rule') expect(id?.readOnly, `${name}: read id`).toBe(true);
    }
  });

  it('answers every create with the new id', () => {
    for (const [name, operations] of Object.entries(MANAGED_RESOURCES)) {
      if (name === 'group_membership_rule') continue;
      const created = successSchema(operations.create);
      const id = created.properties?.id ?? created.properties?.endpoint?.properties?.id;
      expect(id, `${name}: ${operations.create}`).toBeDefined();
      expect(id!.readOnly, `${name}: ${operations.create}`).toBe(true);
    }
  });

  it('marks secrets a client sends as writeOnly, and secrets returned once as such', () => {
    for (const key of ['post /api/admin/targets', 'patch /api/admin/targets/{id}']) {
      expect(requestSchema(key).properties?.bindPassword?.writeOnly, key).toBe(true);
    }
    expect(requestSchema('put /api/admin/applications/{id}/oidc').properties?.rotateSecret?.writeOnly).toBe(true);
    for (const [key, field] of [
      ['put /api/admin/applications/{id}/oidc', 'clientSecret'],
      ['post /api/admin/webhooks', 'secret'],
      ['post /api/admin/webhooks/{id}/secret', 'secret'],
    ] as const) {
      expect(successSchema(key).properties?.[field], `${key} ${field}`).toMatchObject({
        readOnly: true,
        'x-syntra-returned-once': true,
      });
    }
    // And no read publishes them.
    expect(successSchema('get /api/admin/applications/{id}/oidc').properties).not.toHaveProperty('clientSecret');
    expect(successSchema('get /api/admin/webhooks/{id}').properties).not.toHaveProperty('secret');
    expect(successSchema('get /api/admin/targets/{id}').properties).not.toHaveProperty('bindPassword');
  });

  it('publishes the held-for-approval answer on every write Change control can hold', () => {
    // Every route that calls `holdPrivilegedChange`.
    const held = [
      'post /api/admin/webhooks',
      'put /api/admin/webhooks/{id}',
      'patch /api/admin/roles/{id}',
      'post /api/admin/roles/{id}/assignments',
      'post /api/admin/users/{id}/tokens',
      'put /api/admin/tenant',
      'put /api/admin/change-control/policy',
      'post /api/admin/applications/setup',
      'put /api/admin/applications/{id}/saml',
      'post /api/admin/applications/{id}/saml/import',
      'put /api/admin/applications/{id}/oidc',
      'post /api/admin/upstreams',
      'put /api/admin/upstreams/{id}/group-mappings',
      'patch /api/admin/targets/{id}',
      'post /api/admin/credentials/rotations/{id}/cutover',
      'patch /api/admin/sources/{id}',
      'patch /api/admin/person-sources/{id}',
    ];
    for (const key of held) {
      const operation = operationAt(key);
      expect(operation['x-syntra-held-for-approval'], key).toBe(true);
      expect((operation.responses as Record<string, unknown>)['202'], key).toEqual({
        $ref: '#/components/responses/HeldForApproval',
      });
      expect((operation.responses as Record<string, unknown>)['409'], key).toEqual({
        $ref: '#/components/responses/ApprovalRequired',
      });
      expect(operation.parameters, key).toContainEqual(
        expect.objectContaining({ name: 'X-Syntra-Change-Reason', in: 'header', required: false }),
      );
    }
    const flagged = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.entries(methods)
        .filter(([, operation]) => operation['x-syntra-held-for-approval'] === true)
        .map(([method]) => `${method} ${path}`),
    );
    expect(flagged.sort()).toEqual([...held].sort());
    expect(document.components.schemas!.HeldChange).toMatchObject({
      required: ['status', 'changeRequestId', 'links', 'changeRequest'],
      properties: { status: { const: 'pending_approval' } },
    });
  });

  it('lets a token follow a held change it requested', () => {
    const operation = operationAt('get /api/admin/change-requests/{id}');
    expect(operation['x-syntra-token-allowed']).toBe(true);
    expect(successSchema('get /api/admin/change-requests/{id}').properties).toHaveProperty('objectId');
    // Deciding stays session-only.
    expect(operationAt('post /api/admin/change-control/requests/{id}/approve')['x-syntra-token-allowed']).toBe(false);
    expect(operationAt('get /api/admin/change-control')['x-syntra-token-allowed']).toBe(false);
  });
});

describe('markFields', () => {
  const schema = {
    type: 'object',
    properties: {
      id: { type: 'string' },
      endpoint: { anyOf: [{ type: 'object', properties: { id: { type: 'string' } } }, { type: 'null' }] },
      grants: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
    },
  };

  it('marks top-level, nullable-nested and array-item fields, on a copy', () => {
    const marked = markFields(schema, ['id', 'endpoint.id', 'grants[].id'], { readOnly: true });
    const at = (value: unknown, ...keys: (string | number)[]): unknown =>
      keys.reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], value);
    expect(at(marked, 'properties', 'id', 'readOnly')).toBe(true);
    expect(at(marked, 'properties', 'endpoint', 'anyOf', 0, 'properties', 'id', 'readOnly')).toBe(true);
    expect(at(marked, 'properties', 'grants', 'items', 'properties', 'id', 'readOnly')).toBe(true);
    expect(at(schema, 'properties', 'id', 'readOnly')).toBeUndefined();
  });

  it('refuses a path the schema does not have', () => {
    expect(() => markFields(schema, ['secret'], { writeOnly: true }, 'POST /x body')).toThrow(
      'POST /x body: field "secret" not found',
    );
  });
});

describe('deprecation', () => {
  it('gives every deprecated operation at least the six months of notice the README promises', () => {
    for (const route of ROUTE_DESCRIPTIONS) {
      if (route.deprecated) expect(honoursNoticePeriod(route.deprecated), key(route)).toBe(true);
    }
    expect(honoursNoticePeriod({ since: '2026-01-31', sunset: '2026-07-31' })).toBe(true);
    expect(honoursNoticePeriod({ since: '2026-01-31', sunset: '2026-07-30' })).toBe(false);
  });

  it('announces a deprecated route on every response, with RFC 9745 and 8594 headers', async () => {
    // A throwaway instance: nothing in the real API is deprecated today, and
    // the hook must not be shown to work only on the day something is.
    const probe = Fastify({ logger: false });
    registerDeprecationHeaders(probe, [
      {
        method: 'GET',
        url: '/api/admin/widgets/:id',
        tag: 'Widgets',
        summary: 'Get a widget',
        deprecated: { since: '2026-01-01', sunset: '2026-07-01', replacement: 'GET /api/admin/gadgets/:id' },
      },
    ]);
    probe.get('/api/admin/widgets/:id', async () => ({ ok: true }));
    probe.get('/api/admin/gadgets/:id', async () => ({ ok: true }));
    await probe.ready();

    const old = await probe.inject({ method: 'GET', url: '/api/admin/widgets/42' });
    expect(old.headers.deprecation).toBe(`@${Date.UTC(2026, 0, 1) / 1000}`);
    expect(old.headers.sunset).toBe('Wed, 01 Jul 2026 00:00:00 GMT');
    expect(old.headers.link).toBe('</api/admin/gadgets/{id}>; rel="successor-version"');

    const current = await probe.inject({ method: 'GET', url: '/api/admin/gadgets/42' });
    expect(current.headers.deprecation).toBeUndefined();
    await probe.close();

    expect(deprecationHeaders({ since: '2026-01-01', sunset: '2026-07-01' })).not.toHaveProperty('link');
  });
});

describe('toJsonSchema', () => {
  it('describes what a client SENDS: defaults are optional, strictness is closed', () => {
    expect(toJsonSchema(pageQuery)).toMatchObject({
      type: 'object',
      additionalProperties: false,
      properties: {
        q: { type: 'string' },
        page: { type: 'integer', minimum: 1, default: 1 },
      },
    });
    expect(toJsonSchema(pageQuery).required).toBeUndefined();
  });

  it('covers the common contract constructs', () => {
    const schema = z
      .object({
        id: z.string().uuid(),
        kind: z.enum(['a', 'b']),
        note: z.string().max(10).nullable(),
        tags: z.array(z.string()).max(3),
        exact: z.literal('true').optional(),
        either: z.union([z.string(), z.number().int()]),
        trimmed: z.string().trim().transform((value) => value.toUpperCase()),
      })
      .strict();
    // A subset, not an exact match: Zod 4's native `z.toJSONSchema` adds
    // accurate extras of its own (a uuid `pattern`, safe-integer bounds, a
    // `type` beside `const`), and what this test guards is that each construct
    // a contract uses comes out as the right shape at all.
    expect(toJsonSchema(schema)).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['id', 'kind', 'note', 'tags', 'either', 'trimmed'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        kind: { type: 'string', enum: ['a', 'b'] },
        note: { anyOf: [{ type: 'string', maxLength: 10 }, { type: 'null' }] },
        tags: { type: 'array', items: { type: 'string' }, maxItems: 3 },
        exact: { const: 'true' },
        either: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        trimmed: { type: 'string' },
      },
    });
  });
});
