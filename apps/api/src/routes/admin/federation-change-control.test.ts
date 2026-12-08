import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  assignRole,
  createGroup,
  createRole,
  createUser,
  hashPassword,
  setPasswordHash,
} from '@syntra/core';
import { buildTestApp } from '../../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
const PASSWORD = 'a-long-enough-password';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const REASON = 'Agreed in the identity review on Tuesday';
const CLIENT_SECRET = 'upstream-client-secret-value';

let requesterId: string;

async function seed() {
  await withTenant(ctx.tenantId, async (tx) => {
    const owner = await createRole(tx, 'Owner', [
      PERMISSIONS.TENANT_MANAGE,
      PERMISSIONS.ACCESS_MANAGE,
      PERMISSIONS.ACCESS_READ,
    ]);
    const settings = await createRole(tx, 'Settings only', [PERMISSIONS.TENANT_MANAGE]);
    for (const login of ['requester', 'approver', 'settings']) {
      const user = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login });
      await setPasswordHash(tx, user.id, PASSWORD_HASH);
      await assignRole(tx, user.id, login === 'settings' ? settings.id : owner.id);
      if (login === 'requester') requesterId = user.id;
    }
  });
}

async function adminCookie(login: string) {
  const res = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: ctx.host }, payload: { login, password: PASSWORD } });
  const portal = res.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST', url: '/api/auth/elevate', headers: { host: ctx.host, cookie: `syntra_session=${portal}` }, payload: { password: PASSWORD },
  });
  return `syntra_session=${up.cookies.find((c) => c.name === 'syntra_session')!.value}`;
}

const call = (cookie: string, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, reason?: string) =>
  ctx.app.inject({
    method, url,
    headers: { host: ctx.host, cookie, ...(reason ? { 'x-syntra-change-reason': encodeURIComponent(reason) } : {}) },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const hold = async (cookie: string) => {
  const res = await call(cookie, 'PUT', '/api/admin/change-control/policy', { classes: ['federation_config'] });
  expect(res.statusCode).toBe(200);
};

const decide = (cookie: string, id: string, verb: 'approve' | 'reject' | 'withdraw', payload: unknown = {}) =>
  call(cookie, 'POST', `/api/admin/change-control/requests/${id}/${verb}`, payload);

const heldSecrets = () =>
  withTenant(ctx.tenantId, (tx) => tx.secret.count({ where: { name: { startsWith: 'change-request:' } } }));

const upstreamBySlug = (slug: string) =>
  withTenant(ctx.tenantId, (tx) => tx.upstreamIdp.findFirst({ where: { slug } }));

const OIDC_UPSTREAM = {
  slug: 'entra',
  name: 'Entra ID',
  protocol: 'oidc',
  issuerUrl: 'https://login.example.test/entra',
  clientId: 'syntra',
};

const SAML_APP = {
  name: 'Payroll',
  slug: 'payroll',
  protocol: 'saml',
  saml: {
    spEntityId: 'https://payroll.example.test',
    acsUrls: ['https://payroll.example.test/saml/acs'],
    wantAuthnRequestsSigned: false,
  },
};

const OIDC_APP = {
  name: 'Wiki',
  slug: 'wiki',
  protocol: 'oidc',
  launchUrl: 'https://wiki.example.test',
  oidc: { redirectUris: ['https://wiki.example.test/callback'] },
};

let requester: string;
let approver: string;

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await seed();
  requester = await adminCookie('requester');
  approver = await adminCookie('approver');
});

describe('upstream identity providers under separation of duties', () => {
  it('holds the provider, keeps its client secret off the request, and writes both on approval', async () => {
    await hold(requester);
    const body = { ...OIDC_UPSTREAM, clientSecret: CLIENT_SECRET };

    const bare = await call(requester, 'POST', '/api/admin/upstreams', body);
    expect(bare.statusCode).toBe(409);
    expect(bare.json()).toMatchObject({ type: expect.stringContaining('change-approval-required'), changeClass: 'federation_config' });
    expect(await heldSecrets()).toBe(0);

    const held = await call(requester, 'POST', '/api/admin/upstreams', body, REASON);
    expect(held.statusCode).toBe(202);
    const request = held.json().changeRequest;
    expect(request).toMatchObject({
      status: 'pending', changeClass: 'federation_config', operation: 'access.upstream_configure',
      targetType: 'UpstreamIdp', targetId: null, requestedByUserId: requesterId,
    });
    expect(request.summary).toContain('Create identity provider "Entra ID"');
    expect(JSON.stringify(held.json())).not.toContain(CLIENT_SECRET);
    expect(request.proposed.secretHeld).toBe(true);
    expect(await upstreamBySlug('entra')).toBeNull();
    expect(await heldSecrets()).toBe(1);

    const own = await decide(requester, request.id, 'approve');
    expect(own.statusCode).toBe(403);
    expect(own.json().type).toContain('four-eyes-required');

    const approved = await decide(approver, request.id, 'approve');
    expect(approved.statusCode).toBe(200);
    expect(JSON.stringify(approved.json())).not.toContain(CLIENT_SECRET);
    const saved = await upstreamBySlug('entra');
    expect(saved).toMatchObject({ name: 'Entra ID', clientSecretName: 'upstream:entra:client_secret' });
    expect(approved.json().changeRequest).toMatchObject({ status: 'applied', result: { upstreamId: saved!.id } });
    expect(await heldSecrets()).toBe(0);

    const status = await call(requester, 'GET', `/api/admin/change-requests/${request.id}`);
    expect(status.json()).toMatchObject({ status: 'applied', objectId: saved!.id });

    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'access.upstream_configured' } }));
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ secretWritten: true, changeRequestId: request.id });
  });

  it('deletes the held client secret when the request is rejected or withdrawn', async () => {
    await hold(requester);
    const body = { ...OIDC_UPSTREAM, clientSecret: CLIENT_SECRET };

    const first = (await call(requester, 'POST', '/api/admin/upstreams', body, REASON)).json().changeRequest;
    expect(await heldSecrets()).toBe(1);
    expect((await decide(approver, first.id, 'reject', { note: 'Wrong tenant' })).statusCode).toBe(200);
    expect(await heldSecrets()).toBe(0);

    const second = (await call(requester, 'POST', '/api/admin/upstreams', body, REASON)).json().changeRequest;
    expect(await heldSecrets()).toBe(1);
    expect((await decide(requester, second.id, 'withdraw')).statusCode).toBe(200);
    expect(await heldSecrets()).toBe(0);
    expect(await upstreamBySlug('entra')).toBeNull();
  });

  it('invalidates a request once the provider it changes has moved', async () => {
    expect((await call(requester, 'POST', '/api/admin/upstreams', OIDC_UPSTREAM)).statusCode).toBe(201);
    await hold(requester);

    const held = await call(requester, 'POST', '/api/admin/upstreams', { ...OIDC_UPSTREAM, name: 'Entra', clientSecret: CLIENT_SECRET }, REASON);
    expect(held.statusCode).toBe(202);
    const request = held.json().changeRequest;
    expect(request.summary).toContain('Change identity provider "Entra"');
    expect(request.targetId).toBe((await upstreamBySlug('entra'))!.id);

    await withTenant(ctx.tenantId, (tx) => tx.upstreamIdp.updateMany({ where: { slug: 'entra' }, data: { enabled: false } }));

    const stale = await decide(approver, request.id, 'approve');
    expect(stale.statusCode).toBe(409);
    expect(stale.json().type).toContain('stale');
    expect(await upstreamBySlug('entra')).toMatchObject({ name: 'Entra ID', clientSecretName: null });
    expect(await heldSecrets()).toBe(0);
  });

  it('holds group mappings, and refuses an unknown group before anything is held', async () => {
    const created = await call(requester, 'POST', '/api/admin/upstreams', OIDC_UPSTREAM);
    const upstreamId = created.json().id as string;
    const group = await withTenant(ctx.tenantId, (tx) => createGroup(tx, 'Finance'));
    await hold(requester);

    const unknown = await call(requester, 'PUT', `/api/admin/upstreams/${upstreamId}/group-mappings`, {
      mappings: [{ value: 'finance-team', groupId: '00000000-0000-4000-8000-000000000000' }],
    }, REASON);
    expect(unknown.statusCode).toBe(404);

    const held = await call(requester, 'PUT', `/api/admin/upstreams/${upstreamId}/group-mappings`, {
      mappings: [{ value: 'finance-team', groupId: group.id }],
    }, REASON);
    expect(held.statusCode).toBe(202);
    expect((await call(requester, 'GET', `/api/admin/upstreams/${upstreamId}/group-mappings`)).json().mappings).toEqual([]);

    const approved = await decide(approver, held.json().changeRequest.id, 'approve');
    expect(approved.statusCode).toBe(200);
    expect(approved.json().changeRequest.result).toMatchObject({ upstreamId, added: 1, removed: 0 });
    expect((await call(requester, 'GET', `/api/admin/upstreams/${upstreamId}/group-mappings`)).json().mappings)
      .toMatchObject([{ value: 'finance-team', groupId: group.id }]);
  });

  it('refuses an approver without access.manage', async () => {
    await hold(requester);
    const held = await call(requester, 'POST', '/api/admin/upstreams', OIDC_UPSTREAM, REASON);
    const refused = await decide(await adminCookie('settings'), held.json().changeRequest.id, 'approve');
    expect(refused.statusCode).toBe(403);
    expect(await upstreamBySlug('entra')).toBeNull();
  });
});

describe('application sign-in configuration under separation of duties', () => {
  it('holds a new SAML application and a change to its settings', async () => {
    await hold(requester);

    const held = await call(requester, 'POST', '/api/admin/applications/setup', SAML_APP, REASON);
    expect(held.statusCode).toBe(202);
    const create = held.json().changeRequest;
    expect(create).toMatchObject({ operation: 'access.application_setup', targetId: null });
    expect(create.summary).toContain('https://payroll.example.test/saml/acs');
    expect(await withTenant(ctx.tenantId, (tx) => tx.application.count({ where: { slug: 'payroll' } }))).toBe(0);

    const approved = await decide(approver, create.id, 'approve');
    expect(approved.statusCode).toBe(200);
    const applicationId = approved.json().result.applicationId as string;
    const before = (await call(requester, 'GET', `/api/admin/applications/${applicationId}/saml`)).json();
    expect(before.acsUrls).toEqual(['https://payroll.example.test/saml/acs']);

    const change = await call(requester, 'PUT', `/api/admin/applications/${applicationId}/saml`, {
      spEntityId: 'https://payroll.example.test',
      acsUrls: ['https://payroll.example.test/saml/acs', 'https://elsewhere.example.test/acs'],
      wantAuthnRequestsSigned: false,
    }, REASON);
    expect(change.statusCode).toBe(202);
    expect(change.json().changeRequest).toMatchObject({ operation: 'access.saml_configure', targetId: applicationId });
    expect((await call(requester, 'GET', `/api/admin/applications/${applicationId}/saml`)).json().acsUrls)
      .toEqual(['https://payroll.example.test/saml/acs']);

    expect((await decide(approver, change.json().changeRequest.id, 'approve')).statusCode).toBe(200);
    expect((await call(requester, 'GET', `/api/admin/applications/${applicationId}/saml`)).json().acsUrls)
      .toEqual(['https://payroll.example.test/saml/acs', 'https://elsewhere.example.test/acs']);

    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'access.saml_configured' } }));
    expect(events.at(-1)!.payload).toMatchObject({ changeRequestId: change.json().changeRequest.id });
  });

  it('refuses a taken slug before anything is held', async () => {
    expect((await call(requester, 'POST', '/api/admin/applications/setup', SAML_APP)).statusCode).toBe(201);
    await hold(requester);
    const taken = await call(requester, 'POST', '/api/admin/applications/setup', {
      ...SAML_APP, saml: { ...SAML_APP.saml, spEntityId: 'https://other.example.test' },
    }, REASON);
    expect(taken.statusCode).toBe(409);
    expect(taken.json().type).toContain('slug-taken');
  });

  it('holds an OpenID Connect client and hands its secret to the approver once', async () => {
    await hold(requester);

    const held = await call(requester, 'POST', '/api/admin/applications/setup', OIDC_APP, REASON);
    expect(held.statusCode).toBe(202);
    const approved = await decide(approver, held.json().changeRequest.id, 'approve');
    expect(approved.statusCode).toBe(200);
    const { applicationId, clientId, secret } = approved.json().result;
    expect(secret).toEqual(expect.any(String));
    expect(approved.json().changeRequest.result).toEqual({ applicationId, slug: 'wiki', clientId });

    const rotate = await call(requester, 'PUT', `/api/admin/applications/${applicationId}/oidc`, {
      clientId,
      redirectUris: ['https://wiki.example.test/callback', 'https://wiki.example.test/other'],
      rotateSecret: true,
    }, REASON);
    expect(rotate.statusCode).toBe(202);
    expect(rotate.json().changeRequest.summary).toContain('with a new client secret');
    expect((await call(requester, 'GET', `/api/admin/applications/${applicationId}/oidc`)).json().redirectUris)
      .toEqual(['https://wiki.example.test/callback']);

    const rotated = await decide(approver, rotate.json().changeRequest.id, 'approve');
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().result.secret).toEqual(expect.any(String));
    expect(rotated.json().result.secret).not.toBe(secret);
    expect(rotated.json().changeRequest.result).toEqual({ applicationId, clientId });
    expect((await call(requester, 'GET', `/api/admin/applications/${applicationId}/oidc`)).json().redirectUris)
      .toEqual(['https://wiki.example.test/callback', 'https://wiki.example.test/other']);
  });

  it('creates a bookmark directly, and everything directly when the class is not held', async () => {
    expect((await call(requester, 'POST', '/api/admin/applications/setup', OIDC_APP)).statusCode).toBe(201);
    await hold(requester);
    const bookmark = await call(requester, 'POST', '/api/admin/applications/setup', {
      name: 'Intranet', protocol: 'bookmark', launchUrl: 'https://intranet.example.test',
    });
    expect(bookmark.statusCode).toBe(201);
  });
});
