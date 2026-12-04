import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  PERMISSIONS,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  issueApiToken,
  setChangeControlPolicy,
  setPasswordHash,
} from '@syntra/core';
import { changeRequestStatusResponse } from '@syntra/contracts';
import { buildTestApp } from '../../test-support.js';

/**
 * The gaps the Terraform readiness audit left for a decision, as decided
 * (docs/api-terraform-readiness.md): a deactivated group and a retired product
 * hold no name; a taken name answers 409 naming the field and value; a held
 * change can be followed by the token that requested it.
 *
 * Deleting an application with a token is in application-delete.test.ts.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let cookie: string;
let adminId: string;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  adminId = await withTenant(ctx.tenantId, async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    await assignRole(tx, admin.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);
    return admin.id;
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

const newApplication = async (type: 'bookmark' | 'saml' = 'bookmark', slug = 'crm') =>
  (
    await call('POST', '/api/admin/applications', { name: 'CRM', slug, type, launchUrl: 'https://crm.acme.test/' })
  ).json() as { id: string };

const newWorkflow = async () =>
  (
    await call('POST', '/api/admin/automate/workflows', {
      name: 'Granted immediately',
      description: null,
      enabled: true,
      stages: [],
    })
  ).json() as { id: string };

const AD_CONFIG = {
  url: 'ldaps://dc.acme.test:636',
  tlsMode: 'ldaps',
  rejectUnauthorized: false,
  bindDn: 'CN=svc,DC=acme,DC=test',
  baseDn: 'OU=Users,DC=acme,DC=test',
  entitlementSearchBase: 'OU=Groups,DC=acme,DC=test',
  archiveContainer: 'OU=Archive,DC=acme,DC=test',
};

describe('a deactivated group holds no name', () => {
  it('creates a group again under the name of a deactivated one', async () => {
    const first = (await call('POST', '/api/admin/groups', { name: 'Sales' })).json() as { id: string };
    expect((await call('POST', '/api/admin/groups', { name: 'Sales' })).statusCode).toBe(409);

    expect((await call('POST', `/api/admin/groups/${first.id}/deactivate`, { reason: 'Replaced' })).statusCode).toBe(200);
    const second = await call('POST', '/api/admin/groups', { name: 'Sales' });
    expect(second.statusCode).toBe(201);
    expect(second.json().id).not.toBe(first.id);
  });

  it('refuses to reactivate a group whose name an active group now has, naming it', async () => {
    const first = (await call('POST', '/api/admin/groups', { name: 'Sales' })).json() as { id: string };
    await call('POST', `/api/admin/groups/${first.id}/deactivate`, { reason: 'Replaced' });
    const second = (await call('POST', '/api/admin/groups', { name: 'Sales' })).json() as { id: string };

    const res = await call('POST', `/api/admin/groups/${first.id}/reactivate`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      type: expect.stringMatching(/name-taken$/),
      detail: expect.stringContaining('"Sales"'),
      errors: [{ path: 'name' }],
      groupId: second.id,
    });
    const stored = await withTenant(ctx.tenantId, (tx) => tx.group.findUniqueOrThrow({ where: { id: first.id } }));
    expect(stored.status).toBe('inactive');
  });

  it('enforces it in the database too: two active groups cannot share a name', async () => {
    await call('POST', '/api/admin/groups', { name: 'Sales' });
    await expect(
      withTenant(ctx.tenantId, (tx) =>
        tx.group.create({ data: { tenantId: ctx.tenantId, name: 'Sales' } }),
      ),
    ).rejects.toThrow();
    await withTenant(ctx.tenantId, (tx) =>
      tx.group.create({ data: { tenantId: ctx.tenantId, name: 'Sales', status: 'inactive' } }),
    );
  });
});

describe('a retired product holds no slug', () => {
  it('creates a product again under the slug of a retired one, and refuses to bring the old one back', async () => {
    const application = await newApplication();
    const workflow = await newWorkflow();
    const body = {
      name: 'CRM licence',
      slug: 'crm-licence',
      kind: 'application',
      grants: [{ resourceType: 'application', resourceId: application.id }],
      audienceCondition: { all: [] },
      workflowId: workflow.id,
      durationMode: 'permanent',
      status: 'active',
    };
    const first = (await call('POST', '/api/admin/automate/products', body)).json() as { id: string };

    const duplicate = await call('POST', '/api/admin/automate/products', body);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({
      type: expect.stringMatching(/slug-taken$/),
      detail: 'Product "CRM licence" already uses slug "crm-licence".',
      errors: [{ path: 'slug' }],
    });

    expect((await call('PUT', `/api/admin/automate/products/${first.id}`, { ...body, status: 'retired' })).statusCode).toBe(204);
    expect((await call('POST', '/api/admin/automate/products', body)).statusCode).toBe(201);

    const back = await call('PUT', `/api/admin/automate/products/${first.id}`, { ...body, status: 'active' });
    expect(back.statusCode).toBe(409);
    expect(back.json().type).toMatch(/slug-taken$/);
  });
});

describe('a taken name answers 409, naming the field and the value', () => {
  it('for a target system, on create and on rename', async () => {
    const create = (name: string) =>
      call('POST', '/api/admin/targets', { name, type: 'activeDirectory', config: AD_CONFIG, bindPassword: 'secret-bind' });
    expect((await create('Acme AD')).statusCode).toBe(201);
    const second = (await create('Other AD')).json() as { id: string };

    const again = await create('Acme AD');
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      type: expect.stringMatching(/name-taken$/),
      detail: 'Target "Acme AD" already exists.',
      errors: [{ path: 'name' }],
    });
    expect((await call('PATCH', `/api/admin/targets/${second.id}`, { name: 'Acme AD' })).statusCode).toBe(409);
    // Saving its own name is not a clash.
    expect((await call('PATCH', `/api/admin/targets/${second.id}`, { name: 'Other AD' })).statusCode).toBe(204);
  });

  it('for a webhook endpoint, on create and on rename', async () => {
    const create = (name: string) =>
      call('POST', '/api/admin/webhooks', { name, url: 'https://hooks.example.com/syntra', events: [] });
    expect((await create('Ticketing')).statusCode).toBe(201);
    const other = (await create('Chat')).json() as { endpoint: { id: string } };

    const again = await create('Ticketing');
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      type: expect.stringMatching(/name-taken$/),
      detail: 'Webhook endpoint "Ticketing" already exists.',
      errors: [{ path: 'name' }],
    });
    expect((await call('PUT', `/api/admin/webhooks/${other.endpoint.id}`, { name: 'Ticketing' })).statusCode).toBe(409);
  });

  it('for a claim already mapped on the application', async () => {
    const application = await newApplication('saml', 'saml-app');
    const claim = { protocol: 'saml', claimName: 'email', sourceKind: 'user', sourceField: 'email' };
    expect((await call('POST', `/api/admin/applications/${application.id}/claims`, claim)).statusCode).toBe(201);
    const again = await call('POST', `/api/admin/applications/${application.id}/claims`, claim);
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({
      type: expect.stringMatching(/claim-taken$/),
      detail: 'Claim "email" (saml) is already mapped on "CRM".',
      errors: [{ path: 'claimName' }],
    });
    // The other protocol is a different claim.
    expect(
      (await call('POST', `/api/admin/applications/${application.id}/claims`, { ...claim, protocol: 'oidc' })).statusCode,
    ).toBe(201);
  });
});

describe('following a held change with a token', () => {
  const tokenFor = (login: string) =>
    withTenant(ctx.tenantId, async (tx) => {
      const svc = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login });
      await assignRole(tx, svc.id, (await createRole(tx, login, [PERMISSIONS.TENANT_MANAGE])).id);
      return (await issueApiToken(tx, { userId: svc.id, name: 't', scopes: [], expiresAt: null, createdBy: null })).token;
    });

  const asToken = (
    token: string,
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) =>
    ctx.app.inject({
      method,
      url,
      headers: { host: ctx.host, authorization: `Bearer ${token}`, ...headers },
      ...(payload === undefined ? {} : { payload }),
    });

  it('answers 202 with the change id and a link only the requester can read', async () => {
    await withTenant(ctx.tenantId, (tx) =>
      setChangeControlPolicy(tx, ['webhook_endpoint'], { actorUserId: adminId, sourceIp: null }),
    );
    const token = await tokenFor('svc-terraform');
    const other = await tokenFor('svc-other');

    const held = await asToken(
      token,
      'POST',
      '/api/admin/webhooks',
      { name: 'Ticketing', url: 'https://hooks.example.com/syntra', events: [] },
      { 'x-syntra-change-reason': encodeURIComponent('Ticket CHG-1: ticketing webhook') },
    );
    expect(held.statusCode).toBe(202);
    const body = held.json() as { status: string; changeRequestId: string; links: { self: string } };
    expect(body.status).toBe('pending_approval');
    expect(body.links.self).toBe(`/api/admin/change-requests/${body.changeRequestId}`);
    expect(held.headers.location).toBe(body.links.self);

    const pending = await asToken(token, 'GET', body.links.self);
    expect(pending.statusCode).toBe(200);
    expect(changeRequestStatusResponse.strict().parse(pending.json())).toMatchObject({
      id: body.changeRequestId,
      status: 'pending',
      objectId: null,
    });

    // Not another account's request, and no list or decision for a token.
    expect((await asToken(other, 'GET', body.links.self)).statusCode).toBe(404);
    expect((await asToken(token, 'GET', '/api/admin/change-control')).statusCode).toBe(403);
    expect(
      (await asToken(token, 'POST', `/api/admin/change-control/requests/${body.changeRequestId}/approve`, {}))
        .statusCode,
    ).toBe(403);

    // Approved by a second administrator (the console session in `cookie`,
    // stepped up in beforeEach), through the real route: the token's read
    // then names the endpoint the approval created.
    const approved = await call('POST', `/api/admin/change-control/requests/${body.changeRequestId}/approve`, {});
    expect(approved.statusCode).toBe(200);
    const created = await withTenant(ctx.tenantId, (tx) =>
      tx.webhookEndpoint.findFirstOrThrow({ where: { name: 'Ticketing' }, select: { id: true } }),
    );
    const endpointId = created.id;
    const applied = changeRequestStatusResponse
      .strict()
      .parse((await asToken(token, 'GET', body.links.self)).json());
    expect(applied).toMatchObject({ status: 'applied', objectId: endpointId });
    expect((await asToken(token, 'GET', `/api/admin/webhooks/${endpointId}`)).statusCode).toBe(200);
  });
});
