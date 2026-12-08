import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  assignRole,
  createApplication,
  createGroup,
  createRole,
  createUser,
  hashPassword,
  setPasswordHash,
} from '@syntra/core';
import { buildTestApp } from '../test-support.js';

/** RADIUS application settings and clients over HTTP. */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let appId: string;
let ldapAppId: string;
let cookie: string;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const db = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant(ctx.tenantId, fn);

const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: object) =>
  ctx.app.inject({ method, url, headers: { host: ctx.host, cookie: `syntra_session=${cookie}` }, ...(payload ? { payload } : {}) });

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await db(async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    await assignRole(tx, admin.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);
    appId = (await createApplication(tx, { name: 'VPN', slug: 'vpn', type: 'radius' })).id;
    ldapAppId = (await createApplication(tx, { name: 'NAS', slug: 'nas', type: 'ldap' })).id;
  });
  const portal = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: ctx.host }, payload: { login: 'admin', password: PASSWORD } });
  const portalCookie = portal.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${portalCookie}` },
    payload: { password: PASSWORD },
  });
  cookie = up.cookies.find((c) => c.name === 'syntra_session')!.value;
});

describe('RADIUS application routes', () => {
  it('creates the settings with defaults, then saves reply attributes', async () => {
    expect((await call('GET', `/api/admin/applications/${appId}/radius`)).statusCode).toBe(404);
    const first = await call('PUT', `/api/admin/applications/${appId}/radius`, {});
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ primaryPasswordAllowed: false, totpRequired: false, replyAttributes: [], clients: [] });

    const group = await db((tx) => createGroup(tx, 'VPN admins'));
    const saved = await call('PUT', `/api/admin/applications/${appId}/radius`, {
      totpRequired: true,
      replyAttributes: [
        { attribute: 'Class', value: 'admins', groupId: group.id },
        { attribute: 'Session-Timeout', value: '28800' },
      ],
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      totpRequired: true,
      replyAttributes: [
        { attribute: 'Class', value: 'admins', groupId: group.id },
        { attribute: 'Session-Timeout', value: '28800', groupId: null },
      ],
    });
    const event = await db((tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'access.radius_configured' }, orderBy: { sequence: 'desc' } }));
    expect(event.payload).toMatchObject({ totpRequired: true });
  });

  it('refuses a group-dependent Session-Timeout with the field named', async () => {
    const group = await db((tx) => createGroup(tx, 'VPN admins'));
    const res = await call('PUT', `/api/admin/applications/${appId}/radius`, {
      replyAttributes: [{ attribute: 'Session-Timeout', value: '60', groupId: group.id }],
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ errors: [{ path: 'replyAttributes' }] });
  });

  it('adds a client and shows its secret once, replaces it, and removes it', async () => {
    const added = await call('POST', `/api/admin/applications/${appId}/radius/clients`, { name: 'vpn-gw', address: '192.0.2.10' });
    expect(added.statusCode).toBe(201);
    const body = added.json<{ client: { id: string; address: string }; secret: string }>();
    expect(body.client.address).toBe('192.0.2.10/32');
    expect(body.secret).toMatch(/^[A-Za-z0-9]{40}$/);

    const read = await call('GET', `/api/admin/applications/${appId}/radius`);
    expect(JSON.stringify(read.json())).not.toContain(body.secret);
    expect(read.json()).toMatchObject({ clients: [{ name: 'vpn-gw', address: '192.0.2.10/32' }] });
    const created = await db((tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'access.radius_client_created' } }));
    expect(JSON.stringify(created.payload)).not.toContain(body.secret);

    const replaced = await call('POST', `/api/admin/applications/${appId}/radius/clients/${body.client.id}/secret`, {});
    expect(replaced.statusCode).toBe(200);
    expect(replaced.json<{ secret: string }>().secret).not.toBe(body.secret);

    expect((await call('DELETE', `/api/admin/applications/${appId}/radius/clients/${body.client.id}`)).statusCode).toBe(204);
    expect(await db((tx) => tx.radiusClient.count())).toBe(0);
    expect(await db((tx) => tx.secret.count({ where: { name: { startsWith: 'radius-client/' } } }))).toBe(0);
  });

  it('refuses an address that is not an address or range, naming the field', async () => {
    for (const address of ['vpn.example.com', '192.0.2.10/24', '10.0.0.0/33']) {
      const res = await call('POST', `/api/admin/applications/${appId}/radius/clients`, { name: 'x', address });
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ errors: [{ path: 'address' }] });
    }
  });

  it("makes a service account's app password for a RADIUS application, with the login as user name", async () => {
    await call('PUT', `/api/admin/applications/${appId}/radius`, {});
    const svc = await db((tx) => createUser(tx, { login: 'svc-vpn', email: 'svc@acme.test', displayName: 'VPN probe', kind: 'service' }));
    const res = await call('POST', `/api/admin/users/${svc.id}/app-passwords`, { applicationId: appId, name: 'probe' });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ applicationName: 'VPN', bindDn: null, userName: 'svc-vpn', password: expect.stringMatching(/^sap_/) });
  });

  it('answers 409 for an application that is not RADIUS', async () => {
    expect((await call('PUT', `/api/admin/applications/${ldapAppId}/radius`, {})).statusCode).toBe(409);
  });

  it('deletes the client secrets with the application', async () => {
    await call('POST', `/api/admin/applications/${appId}/radius/clients`, { name: 'vpn-gw', address: '192.0.2.10' });
    const res = await call('DELETE', `/api/admin/applications/${appId}`, { confirm: 'VPN' });
    expect(res.statusCode).toBe(200);
    expect(await db((tx) => tx.secret.count({ where: { name: { startsWith: 'radius-client/' } } }))).toBe(0);
    const event = await db((tx) => tx.auditEvent.findFirstOrThrow({ where: { action: 'application.deleted', outcome: 'success' } }));
    expect(event.payload).toMatchObject({ protocol: 'radius', revoked: { radiusClients: 1 } });
  });
});
