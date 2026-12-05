import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  setPasswordHash,
} from '@syntra/core';
import {
  applicationAssignmentView,
  applicationResponse,
  assignmentCreatedResponse,
  claimMappingResponse,
  groupResponse,
  oidcClientResponse,
  oidcClientWriteResponse,
  orgUnitDetailResponse,
  orgUnitResponse,
  productResponse,
  samlConfigResponse,
  targetSystemResponse,
  webhookEndpointResponse,
} from '@syntra/contracts';
import { buildTestApp } from '../../test-support.js';
import { PAGE_ROWS } from '../../openapi/document.js';

/**
 * What the Terraform provider relies on, against a real database: every
 * managed resource can be read back by id, reads answer exactly the published
 * schema (`.strict()`, so a field the handler adds and the document does not
 * name fails here), and a removed resource reads as 404.
 *
 * See docs/api-terraform-readiness.md.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let cookie: string;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const MISSING = '00000000-0000-4000-8000-000000000000';

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await withTenant(ctx.tenantId, async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    await assignRole(tx, admin.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);
  });
  const login = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login: 'admin', password: PASSWORD },
  });
  const portal = login.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${portal}` },
    payload: { password: PASSWORD },
  });
  cookie = up.cookies.find((c) => c.name === 'syntra_session')!.value;
});

const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) => {
  const headers = { host: ctx.host, cookie: `syntra_session=${cookie}` };
  return payload === undefined
    ? ctx.app.inject({ method, url, headers })
    : ctx.app.inject({ method, url, headers, payload });
};

const newApplication = async (type: 'bookmark' | 'saml' | 'oidc' = 'bookmark', slug = 'crm') => {
  const res = await call('POST', '/api/admin/applications', {
    name: 'CRM',
    slug,
    type,
    launchUrl: 'https://crm.acme.test/',
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string };
};

describe('applications', () => {
  it('reads one back by id, as the create answered it', async () => {
    const created = await newApplication();
    const read = await call('GET', `/api/admin/applications/${created.id}`);
    expect(read.statusCode).toBe(200);
    expect(applicationResponse.strict().parse(read.json())).toEqual(
      applicationResponse.strict().parse(created),
    );
  });

  it('answers 404 for an id the tenant does not have', async () => {
    expect((await call('GET', `/api/admin/applications/${MISSING}`)).statusCode).toBe(404);
  });

  it('reads back SAML and OpenID Connect configuration in the published shape', async () => {
    const saml = await newApplication('saml', 'saml-app');
    expect(
      (
        await call('PUT', `/api/admin/applications/${saml.id}/saml`, {
          spEntityId: 'https://sp.acme.test',
          acsUrls: ['https://sp.acme.test/acs'],
          wantAuthnRequestsSigned: false,
        })
      ).statusCode,
    ).toBe(200);
    samlConfigResponse.strict().parse((await call('GET', `/api/admin/applications/${saml.id}/saml`)).json());

    const oidc = await newApplication('oidc', 'oidc-app');
    const body = { clientId: 'crm', redirectUris: ['https://crm.acme.test/cb'] };
    const first = oidcClientWriteResponse.strict().parse(
      (await call('PUT', `/api/admin/applications/${oidc.id}/oidc`, body)).json(),
    );
    expect(first.clientSecret).toEqual(expect.any(String));
    // A repeated PUT changes nothing and returns no secret.
    const again = oidcClientWriteResponse.strict().parse(
      (await call('PUT', `/api/admin/applications/${oidc.id}/oidc`, body)).json(),
    );
    expect(again.clientSecret).toBeNull();
    const read = oidcClientResponse.strict().parse(
      (await call('GET', `/api/admin/applications/${oidc.id}/oidc`)).json(),
    );
    expect(read).not.toHaveProperty('clientSecret');
    expect(read).not.toHaveProperty('clientSecretHash');
  });
});

describe('application assignments', () => {
  it('answers a create with the id, reads it back, and reads 404 after removal', async () => {
    const application = await newApplication();
    const group = (await call('POST', '/api/admin/groups', { name: 'Sales' })).json() as { id: string };

    const created = await call('POST', `/api/admin/applications/${application.id}/assignments`, {
      type: 'group',
      id: group.id,
    });
    expect(created.statusCode).toBe(201);
    const assignment = assignmentCreatedResponse.strict().parse(created.json());
    expect(assignment).toMatchObject({ ok: true, subjectType: 'group', groupId: group.id });

    // Idempotent: the same subject again is the same assignment.
    const again = await call('POST', `/api/admin/applications/${application.id}/assignments`, {
      type: 'group',
      id: group.id,
    });
    expect(again.json().id).toBe(assignment.id);

    const url = `/api/admin/applications/${application.id}/assignments/${assignment.id}`;
    const read = await call('GET', url);
    expect(read.statusCode).toBe(200);
    expect(applicationAssignmentView.strict().parse(read.json())).toMatchObject({ id: assignment.id, name: 'Sales' });

    expect((await call('DELETE', url)).statusCode).toBe(204);
    expect((await call('GET', url)).statusCode).toBe(404);
  });

  it('does not read another application\'s assignment through this one', async () => {
    const first = await newApplication('bookmark', 'first');
    const second = await newApplication('bookmark', 'second');
    const group = (await call('POST', '/api/admin/groups', { name: 'Sales' })).json() as { id: string };
    const assignment = (
      await call('POST', `/api/admin/applications/${first.id}/assignments`, { type: 'group', id: group.id })
    ).json() as { id: string };
    expect(
      (await call('GET', `/api/admin/applications/${second.id}/assignments/${assignment.id}`)).statusCode,
    ).toBe(404);
  });
});

describe('claim mappings', () => {
  it('reads one back by id and reads 404 after removal', async () => {
    const application = await newApplication('saml', 'saml-app');
    const created = await call('POST', `/api/admin/applications/${application.id}/claims`, {
      protocol: 'saml',
      claimName: 'email',
      sourceKind: 'user',
      sourceField: 'email',
    });
    expect(created.statusCode).toBe(201);
    const mapping = claimMappingResponse.strict().parse(created.json());

    const url = `/api/admin/applications/${application.id}/claims/${mapping.id}`;
    const read = await call('GET', url);
    expect(read.statusCode).toBe(200);
    expect(claimMappingResponse.strict().parse(read.json())).toEqual(mapping);

    const other = await newApplication('saml', 'other');
    expect((await call('GET', `/api/admin/applications/${other.id}/claims/${mapping.id}`)).statusCode).toBe(404);

    expect((await call('DELETE', url)).statusCode).toBe(204);
    expect((await call('GET', url)).statusCode).toBe(404);
  });
});

describe('webhook endpoints', () => {
  it('reads one back by id without the secret, and reads 404 after removal', async () => {
    const created = await call('POST', '/api/admin/webhooks', {
      name: 'Ticketing',
      url: 'https://hooks.example.com/syntra',
      events: ['approvals'],
    });
    expect(created.statusCode).toBe(201);
    const { endpoint, secret } = created.json() as { endpoint: { id: string }; secret: string };

    const read = await call('GET', `/api/admin/webhooks/${endpoint.id}`);
    expect(read.statusCode).toBe(200);
    expect(webhookEndpointResponse.strict().parse(read.json())).toMatchObject({ id: endpoint.id, name: 'Ticketing' });
    expect(read.body).not.toContain(secret);

    expect((await call('DELETE', `/api/admin/webhooks/${endpoint.id}`)).statusCode).toBe(204);
    expect((await call('GET', `/api/admin/webhooks/${endpoint.id}`)).statusCode).toBe(404);
  });

  it('answers 400, not 500, for an id that is not a uuid', async () => {
    expect((await call('GET', '/api/admin/webhooks/not-a-uuid')).statusCode).toBe(400);
    expect((await call('PUT', '/api/admin/webhooks/not-a-uuid', { enabled: false })).statusCode).toBe(400);
    expect((await call('DELETE', '/api/admin/webhooks/not-a-uuid')).statusCode).toBe(400);
  });
});

describe('groups and org units', () => {
  it('answer create and read in the published shape', async () => {
    const group = await call('POST', '/api/admin/groups', { name: 'Sales', description: 'Sales team' });
    expect(group.statusCode).toBe(201);
    const created = groupResponse.strict().parse(group.json());
    groupResponse.strict().parse((await call('GET', `/api/admin/groups/${created.id}`)).json());

    const unit = await call('POST', '/api/admin/org-units', { name: 'Finance' });
    expect(unit.statusCode).toBe(201);
    const createdUnit = orgUnitResponse.strict().parse(unit.json());
    orgUnitDetailResponse.strict().parse((await call('GET', `/api/admin/org-units/${createdUnit.id}`)).json());
  });
});

describe('products', () => {
  it('read back in the published shape', async () => {
    const application = await newApplication();
    const workflow = (
      await call('POST', '/api/admin/automate/workflows', {
        name: 'Granted immediately',
        description: null,
        enabled: true,
        stages: [],
      })
    ).json() as { id: string };
    const created = await call('POST', '/api/admin/automate/products', {
      name: 'CRM licence',
      slug: 'crm-licence',
      kind: 'application',
      grants: [{ resourceType: 'application', resourceId: application.id }],
      audienceCondition: { all: [] },
      workflowId: workflow.id,
      durationMode: 'permanent',
      status: 'active',
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };
    const read = productResponse.strict().parse((await call('GET', `/api/admin/automate/products/${id}`)).json());
    expect(read.grants).toEqual([expect.objectContaining({ resourceType: 'application', resourceId: application.id })]);
  });

  it('takes a 4-hour product read back as it was read', async () => {
    const application = await newApplication();
    const workflow = (
      await call('POST', '/api/admin/automate/workflows', {
        name: 'Granted immediately',
        description: null,
        enabled: true,
        stages: [],
      })
    ).json() as { id: string };
    const created = await call('POST', '/api/admin/automate/products', {
      name: 'Prod admin',
      slug: 'prod-admin',
      kind: 'application',
      grants: [{ resourceType: 'application', resourceId: application.id }],
      audienceCondition: { all: [] },
      workflowId: workflow.id,
      durationMode: 'requesterChoice',
      defaultDurationHours: 4,
      maxDurationHours: 48,
      status: 'active',
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };
    const read = productResponse.strict().parse((await call('GET', `/api/admin/automate/products/${id}`)).json());
    expect(read).toMatchObject({
      defaultDurationMinutes: 240,
      defaultDurationDays: null,
      maxDurationMinutes: 2880,
      maxDurationDays: 2,
    });

    // GET, then PUT what was read, as a provider does: null days beside
    // 240 minutes is not a disagreement.
    const { id: _id, tenantId: _t, createdAt: _c, updatedAt: _u, grants, ...rest } = read;
    const put = await call('PUT', `/api/admin/automate/products/${id}`, {
      ...rest,
      grants: grants.map((g) => ({
        resourceType: g.resourceType,
        resourceId: g.resourceId,
        targetSystemId: g.targetSystemId,
        optional: g.optional,
      })),
    });
    expect(put.statusCode).toBe(204);
  });
});

describe('target systems', () => {
  it('read back every threshold the update accepts, including the container cap', async () => {
    const created = await call('POST', '/api/admin/targets', {
      name: 'Acme AD',
      type: 'activeDirectory',
      config: {
        url: 'ldaps://dc.acme.test:636',
        tlsMode: 'ldaps',
        rejectUnauthorized: false,
        bindDn: 'CN=svc,DC=acme,DC=test',
        baseDn: 'OU=Users,DC=acme,DC=test',
        entitlementSearchBase: 'OU=Groups,DC=acme,DC=test',
        archiveContainer: 'OU=Archive,DC=acme,DC=test',
      },
      bindPassword: 'super-secret-bind',
    });
    expect(created.statusCode).toBe(201);
    const { id } = created.json() as { id: string };

    expect(
      (await call('PATCH', `/api/admin/targets/${id}`, { thresholds: { maxContainerCreatesPerRun: 9 } })).statusCode,
    ).toBe(204);

    const read = await call('GET', `/api/admin/targets/${id}`);
    expect(read.statusCode).toBe(200);
    expect(targetSystemResponse.strict().parse(read.json()).maxContainerCreatesPerRun).toBe(9);
    expect(read.body).not.toContain('super-secret-bind');
  });
});

describe('paged lists', () => {
  it('each returns its rows under the key the document publishes', async () => {
    const group = (await call('POST', '/api/admin/groups', { name: 'Sales' })).json() as { id: string };
    for (const [route, key] of Object.entries(PAGE_ROWS)) {
      if (key === null) continue;
      const url = route.replace('GET ', '').replace(':id', group.id);
      const res = await call('GET', `${url}?page=1&pageSize=5`);
      expect(res.statusCode, route).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(Array.isArray(body[key]), route).toBe(true);
      expect(body, route).toMatchObject({ page: 1, pageSize: 5 });
      expect(typeof body.total, route).toBe('number');
    }
  });
});
