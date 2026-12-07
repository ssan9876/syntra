import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  OWNER_PERMISSIONS,
  addRule,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  setPasswordHash,
} from '@syntra/core';
import { buildNegotiateCredential, writeKeytab } from '@syntra/protocols/kerberos/testing';
import { buildTestApp } from '../test-support.js';

/**
 * Windows sign-in end to end: settings and keytab through the admin routes,
 * then `/api/auth/kerberos/start` with tickets built against the same key.
 */

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let adminCookie: string;
let sourceId: string;
let jdoeId: string;

const PASSWORD = 'correct horse battery staple';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const REALM = 'CORP.EXAMPLE.COM';
const SPN = 'HTTP/sso.corp.example.com';
const OFFICE_IP = '10.1.2.3';
const HOME_IP = '203.0.113.9';
const serviceKey = randomBytes(32);

async function elevated(login: string): Promise<string> {
  const signIn = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login, password: PASSWORD },
  });
  const portal = signIn.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${portal}` },
    payload: { password: PASSWORD },
  });
  return up.cookies.find((c) => c.name === 'syntra_session')!.value;
}

const admin = (method: 'GET' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  ctx.app.inject({
    method,
    url: `/api/admin${url}`,
    headers: { host: ctx.host, cookie: `syntra_session=${adminCookie}` },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const settings = (enabled: boolean) => ({
  enabled,
  realm: REALM.toLowerCase(),
  servicePrincipal: SPN,
  directorySourceId: sourceId,
  matchBy: 'samAccountName',
});

const ticket = (client = 'jdoe', over: Partial<Parameters<typeof buildNegotiateCredential>[0]> = {}) =>
  buildNegotiateCredential({ serviceKey, realm: REALM, servicePrincipal: SPN, client, kvno: 4, mutual: true, ...over }).credential;

const start = (headers: Record<string, string> = {}, ip = OFFICE_IP) =>
  ctx.app.inject({
    method: 'GET',
    url: '/api/auth/kerberos/start?next=%2Fapps',
    headers: { host: ctx.host, ...headers },
    remoteAddress: ip,
  });

const loginEvents = () =>
  withTenant(ctx.tenantId, (tx) =>
    tx.auditEvent.findMany({ where: { action: 'auth.login' }, orderBy: { occurredAt: 'asc' } }),
  );

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();

  await withTenant(ctx.tenantId, async (tx) => {
    const owner = await createUser(tx, { login: 'admin', email: 'admin@acme.test', displayName: 'Ada' });
    await setPasswordHash(tx, owner.id, PASSWORD_HASH);
    await assignRole(tx, owner.id, (await createRole(tx, 'Owner', OWNER_PERMISSIONS)).id);

    const source = await tx.directorySource.create({
      data: { tenantId: ctx.tenantId, name: 'Corp AD', type: 'ldap', config: {}, secretName: 'src:corp' },
    });
    sourceId = source.id;
    await tx.attributeMapping.create({
      data: {
        tenantId: ctx.tenantId, sourceId, objectType: 'user',
        sourceAttribute: 'sAMAccountName', targetField: 'login', isCorrelation: true,
      },
    });
    const jdoe = await tx.user.create({
      data: {
        tenantId: ctx.tenantId, login: 'jdoe', email: 'jdoe@acme.test', displayName: 'J Doe',
        status: 'active', sourceId, sourceAnchor: 'anchor-jdoe',
      },
    });
    jdoeId = jdoe.id;
    await createUser(tx, { login: 'local', email: 'local@acme.test', displayName: 'Local' });
  });
  adminCookie = await elevated('admin');
});

async function turnOn(): Promise<void> {
  expect((await admin('PUT', '/kerberos', settings(false))).statusCode).toBe(200);
  const keytab = writeKeytab([
    { principal: SPN, realm: REALM, kvno: 4, etype: 18, key: serviceKey },
    { principal: SPN, realm: REALM, kvno: 4, etype: 23, key: randomBytes(16) },
  ]);
  const upload = await admin('PUT', '/kerberos/keytab', { keytab: keytab.toString('base64') });
  expect(upload.statusCode).toBe(200);
  expect((await admin('PUT', '/kerberos', settings(true))).statusCode).toBe(200);
  await withTenant(ctx.tenantId, (tx) =>
    addRule(tx, { name: 'Office', outcome: 'kerberos', ipRanges: ['10.0.0.0/8'] }),
  );
}

describe('Windows sign-in settings', () => {
  it('keeps only AES keys and never returns them', async () => {
    expect((await admin('PUT', '/kerberos', settings(false))).statusCode).toBe(200);
    const keytab = writeKeytab([
      { principal: SPN, realm: REALM, kvno: 4, etype: 18, key: serviceKey },
      { principal: SPN, realm: REALM, kvno: 4, etype: 23, key: randomBytes(16) },
    ]);
    const upload = await admin('PUT', '/kerberos/keytab', { keytab: keytab.toString('base64') });
    expect(upload.statusCode).toBe(200);
    expect(upload.json()).toMatchObject({
      keys: [{ principal: SPN, realm: REALM, kvno: 4, etype: 'aes256-cts-hmac-sha1-96', matches: true }],
      skipped: [{ kvno: 4, etype: 'rc4-hmac' }],
    });
    const read = await admin('GET', '/kerberos');
    expect(read.json()).toMatchObject({ realm: REALM, enabled: false });
    for (const body of [upload.body, read.body]) {
      expect(body).not.toContain(serviceKey.toString('base64'));
      expect(body).not.toContain(serviceKey.toString('hex'));
    }
    const events = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: { startsWith: 'kerberos.' } } }),
    );
    expect(events.map((e) => e.action).sort()).toEqual(['kerberos.keytab_uploaded', 'kerberos.settings_changed']);
    expect(JSON.stringify(events)).not.toContain(serviceKey.toString('base64'));
  });

  it('refuses a file that is not a keytab, and turning on without one', async () => {
    expect((await admin('PUT', '/kerberos', settings(false))).statusCode).toBe(200);
    const bad = await admin('PUT', '/kerberos/keytab', { keytab: Buffer.from('not a keytab').toString('base64') });
    expect(bad.statusCode).toBe(400);
    const on = await admin('PUT', '/kerberos', settings(true));
    expect(on.statusCode).toBe(400);
    expect(on.json().detail).toMatch(/Upload a keytab first/);
  });
});

describe('GET /api/auth/kerberos/available', () => {
  it('is false until turned on, and only from a network a rule names', async () => {
    const ask = (ip: string, cookie?: string) =>
      ctx.app.inject({
        method: 'GET',
        url: '/api/auth/kerberos/available',
        headers: { host: ctx.host, ...(cookie ? { cookie } : {}) },
        remoteAddress: ip,
      });
    expect((await ask(OFFICE_IP)).json()).toEqual({ available: false });
    await turnOn();
    expect((await ask(OFFICE_IP)).json()).toEqual({ available: true });
    expect((await ask(HOME_IP)).json()).toEqual({ available: false });
    expect((await ask(OFFICE_IP, 'syntra_kerberos_tried=1')).json()).toEqual({ available: false });
  });
});

describe('GET /api/auth/kerberos/start', () => {
  it('sends a network no rule names straight back to the sign-in page', async () => {
    await turnOn();
    const res = await start({}, HOME_IP);
    expect(res.statusCode).toBe(302);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(res.headers.location).toBe('/login?next=%2Fapps&windows=0');
  });

  it('asks for a ticket once, with a page that falls back to sign-in', async () => {
    await turnOn();
    const res = await start();
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Negotiate');
    expect(res.body).toContain('url=/login?next=%2Fapps&#38;windows=0');
    expect(res.cookies.find((c) => c.name === 'syntra_kerberos_tried')).toBeDefined();
  });

  it('signs a mapped account in, answers mutual authentication and audits the method', async () => {
    await turnOn();
    const res = await start({ authorization: `Negotiate ${ticket()}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/apps');
    expect(res.headers['www-authenticate']).toMatch(/^Negotiate [A-Za-z0-9+/]+=*$/);
    const session = res.cookies.find((c) => c.name === 'syntra_session');
    expect(session?.value).toBeTruthy();

    const me = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/session',
      headers: { host: ctx.host, cookie: `syntra_session=${session!.value}` },
    });
    expect(me.json()).toMatchObject({ userId: jdoeId });

    const events = await loginEvents();
    const kerberos = events.filter((e) => (e.payload as { principal?: string }).principal === 'kerberos');
    expect(kerberos).toHaveLength(1);
    expect(kerberos[0]).toMatchObject({
      outcome: 'success',
      payload: { method: 'kerberos', kerberosPrincipal: `jdoe@${REALM}` },
    });
  });

  it('asks for a second factor when the policy requires one', async () => {
    await turnOn();
    await withTenant(ctx.tenantId, (tx) => addRule(tx, { name: 'MFA', outcome: 'require_mfa' }));
    const res = await start({ authorization: `Negotiate ${ticket()}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).not.toBe('/apps');
    expect(res.headers.location).not.toContain('windows=0');
    expect(res.cookies.find((c) => c.name === 'syntra_session')?.value ?? '').toBe('');
  });

  it('refuses a replayed ticket, an unknown or local account, NTLM and RC4, back to sign-in each time', async () => {
    await turnOn();
    const credential = ticket();
    expect((await start({ authorization: `Negotiate ${credential}` })).headers.location).toBe('/apps');

    const cases: Array<[string, string]> = [
      [credential, 'replay'],
      [ticket('nobody'), 'no_match'],
      [ticket('local'), 'local_account'],
      [Buffer.from('NTLMSSP\0\x01\0\0\0').toString('base64'), 'ntlm'],
      [ticket('jdoe', { serviceKey: randomBytes(32) }), 'decrypt_failed'],
    ];
    for (const [token] of cases) {
      const res = await start({ authorization: `Negotiate ${token}` });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/login?next=%2Fapps&windows=0');
      expect(res.headers['www-authenticate']).toBeUndefined();
      expect(res.cookies.find((c) => c.name === 'syntra_session')).toBeUndefined();
    }

    const failures = (await loginEvents()).filter((e) => e.outcome === 'failure');
    const reasons = failures.map((e) => (e.payload as { reason: string }).reason);
    expect(reasons).toEqual(cases.map(([, reason]) => reason));
    for (const failure of failures) {
      expect(failure.payload).toMatchObject({ method: 'kerberos' });
      expect(JSON.stringify(failure.payload)).not.toContain(credential.slice(20, 60));
    }
  });

  it('does nothing once the keytab is removed', async () => {
    await turnOn();
    expect((await admin('DELETE', '/kerberos/keytab')).statusCode).toBe(200);
    const res = await start({ authorization: `Negotiate ${ticket()}` });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/login?next=%2Fapps&windows=0');
  });
});
