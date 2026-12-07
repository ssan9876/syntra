import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  assignApplication,
  assignRole,
  createApplication,
  createRole,
  createUser,
  ed25519Blob,
  hashPassword,
  parseCertificate,
  parseKrl,
  publicKeyLine,
  setPasswordHash,
} from '@syntra/core';
import { buildTestApp } from '../test-support.js';

/**
 * SSH certificates over HTTP: the console's settings and CA, the portal's
 * issue, and what a server fetches with its token.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let appId: string;
let janeId: string;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const db = <T>(fn: Parameters<typeof withTenant<T>>[1]) => withTenant(ctx.tenantId, fn);
const keyLine = () => publicKeyLine(ed25519Blob(generateKeyPairSync('ed25519').publicKey), 'jane@laptop');

async function signIn(login: string) {
  const res = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: ctx.host }, payload: { login, password: PASSWORD } });
  return res.cookies.find((c) => c.name === 'syntra_session')!.value;
}

async function elevated(login: string): Promise<string> {
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${await signIn(login)}` },
    payload: { password: PASSWORD },
  });
  return up.cookies.find((c) => c.name === 'syntra_session')!.value;
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, cookie: string, payload?: object) =>
  ctx.app.inject({ method, url, headers: { host: ctx.host, cookie: `syntra_session=${cookie}` }, ...(payload ? { payload } : {}) });

const issue = (cookie: string, publicKey = keyLine()) =>
  call('POST', '/api/portal/ssh/certificates', cookie, { applicationId: appId, publicKey });

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  await db(async (tx) => {
    const admin = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, admin.id, PASSWORD_HASH);
    await assignRole(tx, admin.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);
    const jane = await createUser(tx, { login: 'jane', email: 'jane@acme.test', displayName: 'Jane' });
    janeId = jane.id;
    await setPasswordHash(tx, jane.id, PASSWORD_HASH);
    appId = (await createApplication(tx, { name: 'Web servers', slug: 'web-prod', type: 'ssh' })).id;
    await assignApplication(tx, appId, { type: 'user', id: jane.id });
  });
  const put = await call('PUT', `/api/admin/applications/${appId}/ssh`, await elevated('admin'), {});
  expect(put.statusCode).toBe(200);
});

describe('console: SSH application settings', () => {
  it('saves the defaults and shows the sshd_config lines for the application', async () => {
    const res = await call('GET', `/api/admin/applications/${appId}/ssh`, await elevated('admin'));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      principalTemplates: ['{login}@{application}'],
      maxLifetimeMinutes: 480,
      permitPty: true,
      permitPortForwarding: false,
      permitAgentForwarding: false,
      permitX11Forwarding: false,
      requireFreshFactor: false,
      serverTokenCreatedAt: null,
    });
    expect(res.json().sshdConfig).toContain('AuthorizedPrincipalsCommand /bin/echo %u@web-prod');
    expect(res.json().revokedKeysUrl).toMatch(new RegExp(`/ssh/applications/${appId}/revoked-keys$`));
  });

  it('refuses a lifetime over 24 hours and an unknown placeholder', async () => {
    const cookie = await elevated('admin');
    expect((await call('PUT', `/api/admin/applications/${appId}/ssh`, cookie, { maxLifetimeMinutes: 1500 })).statusCode).toBe(400);
    const res = await call('PUT', `/api/admin/applications/${appId}/ssh`, cookie, { principalTemplates: ['{password}'] });
    expect(res.statusCode).toBe(422);
    expect(res.json().errors[0].path).toBe('principalTemplates');
  });

  it('creates an SSH application without a launch address', async () => {
    const res = await call('POST', '/api/admin/applications', await elevated('admin'), { name: 'Bastion', slug: 'bastion', type: 'ssh' });
    expect(res.statusCode).toBe(201);
    expect(res.json().type).toBe('ssh');
  });
});

describe('portal: POST /api/portal/ssh/certificates', () => {
  it('signs a certificate for an assigned person', async () => {
    const res = await issue(await signIn('jane'));
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.status).toBe('issued');
    expect(body.principals).toEqual(['jane@web-prod']);
    expect(body.certificate).toMatch(/^ssh-ed25519-cert-v01@openssh\.com [A-Za-z0-9+/=]+ jane:/);
    const cert = parseCertificate(Buffer.from(body.certificate.split(' ')[1], 'base64'));
    expect(cert.signatureValid).toBe(true);
    expect(cert.serial.toString()).toBe(body.serial);
  });

  it('refuses a person the application is not assigned to', async () => {
    await db((tx) => tx.appAssignment.deleteMany());
    const res = await issue(await signIn('jane'));
    expect(res.statusCode).toBe(403);
    expect(await db((tx) => tx.sshCertificate.count())).toBe(0);
  });

  it('refuses a private key and says so', async () => {
    const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const res = await issue(await signIn('jane'), pem);
    expect(res.statusCode).toBe(422);
    expect(res.json().errors[0]).toEqual({ path: 'publicKey', message: 'private_key' });
    expect(JSON.stringify(await db((tx) => tx.auditEvent.findMany()))).not.toContain('PRIVATE KEY');
  });

  it('asks for a fresh second factor when the application requires one', async () => {
    await call('PUT', `/api/admin/applications/${appId}/ssh`, await elevated('admin'), { requireFreshFactor: true });
    const cookie = await signIn('jane');
    const refused = await issue(cookie);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().type).toMatch(/step-up-required$/);
    await db((tx) => tx.session.updateMany({ where: { userId: janeId }, data: { satisfiedFactor: 'totp' } }));
    expect((await issue(cookie)).statusCode).toBe(201);
  });

  it('lists the person’s applications and certificates, and revokes their own', async () => {
    const cookie = await signIn('jane');
    const made = (await issue(cookie)).json();
    const page = await call('GET', '/api/portal/ssh', cookie);
    expect(page.json().applications).toEqual([
      { id: appId, name: 'Web servers', maxLifetimeMinutes: 480, requireFreshFactor: false, principals: ['jane@web-prod'] },
    ]);
    expect(page.json().certificates.map((c: { id: string }) => c.id)).toEqual([made.id]);
    expect((await call('DELETE', `/api/portal/ssh/certificates/${made.id}`, cookie)).statusCode).toBe(204);
    expect((await call('GET', '/api/portal/ssh', cookie)).json().certificates[0].revokedReason).toBe('revoked');
  });
});

describe('servers: revoked keys and CA keys', () => {
  const fetchAs = (path: string, token?: string) =>
    ctx.app.inject({ method: 'GET', url: `/ssh/applications/${appId}/${path}`, headers: { host: ctx.host, ...(token ? { authorization: `Bearer ${token}` } : {}) } });

  it('needs the application’s server token, made from a fresh elevation and shown once', async () => {
    expect((await fetchAs('revoked-keys')).statusCode).toBe(401);
    expect((await fetchAs('revoked-keys', 'syntra_ssh_wrong')).statusCode).toBe(401);
    const admin = await elevated('admin');
    const made = await call('POST', `/api/admin/applications/${appId}/ssh/server-token`, admin);
    expect(made.statusCode).toBe(201);
    const { token } = made.json();
    expect((await fetchAs('revoked-keys', token)).statusCode).toBe(200);
    expect((await call('GET', `/api/admin/applications/${appId}/ssh`, admin)).json().serverTokenCreatedAt).not.toBeNull();
  });

  it('puts a certificate the console revokes in the KRL, and serves the CA keys', async () => {
    const admin = await elevated('admin');
    const { token } = (await call('POST', `/api/admin/applications/${appId}/ssh/server-token`, admin)).json();
    const made = (await issue(await signIn('jane'))).json();
    const listed = await call('GET', `/api/admin/users/${janeId}/ssh-certificates`, admin);
    expect(listed.json().certificates.map((c: { id: string }) => c.id)).toEqual([made.id]);
    expect((await call('DELETE', `/api/admin/users/${janeId}/ssh-certificates/${made.id}`, admin)).statusCode).toBe(204);

    const krl = await fetchAs('revoked-keys', token);
    expect(krl.headers['content-type']).toBe('application/octet-stream');
    expect(parseKrl(krl.rawPayload).revoked.flatMap((r) => r.serials.map(String))).toEqual([made.serial]);

    const ca = await fetchAs('ca-keys', token);
    expect(ca.body).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+ syntra-[a-z0-9-]+-ssh-user-ca\n$/);
    const page = await call('GET', '/api/admin/ssh/ca', admin);
    expect(page.json().trustedUserCaKeys).toBe(ca.body);
    expect(page.body).not.toContain('PRIVATE');
  });

  it('rotates the CA from a fresh elevation and keeps the old key trusted for the overlap', async () => {
    const admin = await elevated('admin');
    expect((await call('POST', '/api/admin/ssh/ca', admin)).statusCode).toBe(204);
    const rotated = await call('POST', '/api/admin/ssh/ca/rotate', admin, { overlapDays: 2 });
    expect(rotated.statusCode).toBe(200);
    const keys = (await call('GET', '/api/admin/ssh/ca', admin)).json().keys;
    expect(keys.map((k: { status: string }) => k.status)).toEqual(['active', 'outgoing']);
    expect(Date.parse(keys[1].trustedUntil) - Date.now()).toBeGreaterThan(47 * 3600_000);
  });
});
