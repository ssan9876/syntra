import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTenant } from '@syntra/db';
import { bambooHrSourceDocument } from '@syntra/connectors';
import { FakeBambooHr } from '@syntra/connectors/testing';
import {
  PERMISSIONS,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  localMasterKeyProvider,
  previewImportRun,
  setPasswordHash,
  type Permission,
} from '@syntra/core';
import { buildTestApp, createFakeScheduler } from '../../test-support.js';

/**
 * An `httpJson` HR source end to end: the routes, the vault, the real
 * connector and `guardedFetch`, against an in-memory BambooHR served from a
 * local socket. The import it starts is the same run, preview and apply the
 * SFTP source feeds.
 *
 * The one seam: a saved source must name an https:// address
 * (`person_source_encrypted_transport`), and the fake speaks http on the
 * loopback address. `guardedFetch` is the real one, handed the request with
 * only the origin pointed at the fake.
 */
let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let bamboo: FakeBambooHr;
let server: Server;
const baseUrl = 'https://acme.bamboohr.com/api/v1';
const local = vi.hoisted(() => ({ origin: '' }));

vi.mock('../../../../../packages/connectors/src/net/guarded-fetch.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../../../packages/connectors/src/net/guarded-fetch.js')>();
  return {
    ...real,
    guardedFetch: (options: Parameters<typeof real.guardedFetch>[0]) => {
      const fetcher = real.guardedFetch({ ...options, allowPrivateAddresses: true });
      return (url: string | URL, init?: RequestInit) =>
        fetcher(String(url).replace('https://acme.bamboohr.com', local.origin), init);
    },
  };
});

const PASSWORD = 'a-long-enough-password';
const PASSWORD_HASH = await hashPassword(PASSWORD);
const testProvider = localMasterKeyProvider(Buffer.alloc(32, 7));

async function adminCookie(permissions: Permission[]) {
  await withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, { login: 'admin', email: 'a@acme.test', displayName: 'Admin' });
    await setPasswordHash(tx, user.id, PASSWORD_HASH);
    const role = await createRole(tx, 'R', permissions);
    await assignRole(tx, user.id, role.id);
  });
  const login = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login: 'admin', password: PASSWORD },
  });
  const token = login.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${token}` },
    payload: { password: PASSWORD },
  });
  return `syntra_session=${up.cookies.find((c) => c.name === 'syntra_session')!.value}`;
}

const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, cookie: string, payload?: unknown) =>
  ctx.app.inject({
    method,
    url,
    headers: { host: ctx.host, cookie },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const document = (over: Record<string, unknown> = {}) => ({
  ...bambooHrSourceDocument,
  baseUrl,
  ...over,
});

const createSource = (cookie: string, over: Record<string, unknown> = {}) =>
  send('POST', '/api/admin/person-sources', cookie, {
    name: 'BambooHR',
    type: 'httpJson',
    feedMode: 'snapshot',
    config: { document: document() },
    credential: bamboo.apiKey,
    ...over,
  });

const rule = (recordType: 'person' | 'contract', sourceColumn: string, targetField: string) => ({
  recordType,
  sourceColumn,
  targetField,
  transform: 'trim' as const,
  isCorrelation: recordType === 'person' && targetField === 'externalId',
});

const mappings = [
  rule('person', 'employeeId', 'externalId'),
  rule('person', 'firstName', 'givenName'),
  rule('person', 'lastName', 'familyName'),
  rule('person', 'workEmail', 'businessEmail'),
  rule('contract', 'hireDate', 'startDate'),
  rule('contract', 'terminationDate', 'endDate'),
  rule('contract', 'jobTitle', 'jobTitle'),
  rule('contract', 'department', 'department'),
  rule('contract', 'managerEmployeeId', 'managerExternalId'),
];

beforeEach(async () => {
  ctx = await buildTestApp({ scheduler: () => createFakeScheduler() });
  bamboo = new FakeBambooHr();
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === 'string') headers[name] = value;
      }
      // The fake answers for acme.bamboohr.com; the socket is local.
      const answer = bamboo.handle({
        method: request.method ?? 'GET',
        url: `https://acme.bamboohr.com${request.url ?? ''}`,
        headers,
        body: chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : undefined,
      });
      response.statusCode = answer.status;
      for (const [name, value] of Object.entries(answer.headers ?? {})) response.setHeader(name, value);
      if (answer.body === null) response.end();
      else if (typeof answer.body === 'string') response.end(answer.body);
      else {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(answer.body));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  local.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('the shipped person source documents', () => {
  it('are listed with the source types', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_READ]);
    const response = await send('GET', '/api/admin/person-sources/source-documents', cookie);
    expect(response.statusCode).toBe(200);
    expect(response.json().types).toEqual(['sftpDelimited', 'httpJson']);
    expect(response.json().documents.map((entry: { key: string }) => entry.key)).toEqual(['bamboohr', 'personio']);
  });

  it('validates a document and names what is wrong with one', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_READ]);
    const good = await send('POST', '/api/admin/person-sources/source-documents/validate', cookie, {
      document: bambooHrSourceDocument,
    });
    expect(good.json()).toEqual({ valid: true, errors: [] });

    const bad = await send('POST', '/api/admin/person-sources/source-documents/validate', cookie, {
      document: { ...bambooHrSourceDocument, people: { ...bambooHrSourceDocument.people, list: { path: 'reports' } } },
    });
    expect(bad.json().valid).toBe(false);
    expect(bad.json().errors[0].path).toBe('people.list.path');
  });
});

describe('an HR source read over an HTTP API', () => {
  it('stores the credential in the vault and never returns it', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE, PERMISSIONS.SYNC_READ]);
    const created = await createSource(cookie);
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(bamboo.apiKey);
    expect(created.json()).toMatchObject({ type: 'httpJson', config: { maxRecords: 200_000 } });

    const read = await send('GET', `/api/admin/person-sources/${created.json().id}`, cookie);
    const listed = await send('GET', '/api/admin/person-sources', cookie);
    expect(read.body).not.toContain(bamboo.apiKey);
    expect(listed.body).not.toContain(bamboo.apiKey);

    const row = await withTenant(ctx.tenantId, (tx) =>
      tx.personSource.findUniqueOrThrow({ where: { id: created.json().id } }),
    );
    expect(JSON.stringify(row)).not.toContain(bamboo.apiKey);
  });

  it('refuses a document that does not validate, naming the field', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE]);
    const response = await createSource(cookie, {
      config: { document: document({ baseUrl: 'ftp://hr.example.test' }) },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().errors[0].path).toBe('document.baseUrl');
  });

  it('refuses an http:// address, naming the field', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE]);
    const response = await createSource(cookie, {
      config: { document: document({ baseUrl: 'http://acme.bamboohr.com/api/v1' }) },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().errors).toEqual([{ path: 'document.baseUrl', message: 'Use an https:// URL.' }]);

    const source = (await createSource(cookie)).json();
    const moved = await send('PATCH', `/api/admin/person-sources/${source.id}`, cookie, {
      config: { document: document({ baseUrl: 'http://acme.bamboohr.com/api/v1' }) },
      credential: bamboo.apiKey,
    });
    expect(moved.statusCode).toBe(400);
    expect(moved.json().errors[0].path).toBe('document.baseUrl');
  });

  it('tests the connection and reports the columns', async () => {
    bamboo.seedEmployee();
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE, PERMISSIONS.SYNC_READ]);
    const source = (await createSource(cookie)).json();

    const response = await send('POST', `/api/admin/person-sources/${source.id}/test`, cookie);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ok: true, recordsSampled: 1 });
    expect(response.json().columns).toContain('managerEmployeeId');
    expect(response.json().hostKey).toBeUndefined();
  });

  it('reports a wrong credential without it', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE, PERMISSIONS.SYNC_READ]);
    const wrong = 'a-wrong-bamboo-api-key-000000000';
    const source = (await createSource(cookie, { credential: wrong })).json();

    const response = await send('POST', `/api/admin/person-sources/${source.id}/test`, cookie);
    expect(response.json()).toEqual({ ok: false, message: '/reports/custom: the source answered HTTP 401' });

    const run = await previewImportRun(ctx.tenantId, testProvider, source.id);
    expect(run.status).toBe('failed');
    expect(run.error).toBe('/reports/custom: the source answered HTTP 401');
    expect(JSON.stringify(run)).not.toContain(wrong);
  });

  it('wants the credential again when the address or authentication changes', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE, PERMISSIONS.SYNC_READ]);
    const source = (await createSource(cookie)).json();
    const url = `/api/admin/person-sources/${source.id}`;

    // Somewhere else, with the stored credential: refused.
    const moved = await send('PATCH', url, cookie, {
      config: { document: document({ baseUrl: 'https://elsewhere.example.test/api/v1' }) },
    });
    expect(moved.statusCode).toBe(400);
    expect(moved.json().type).toMatch(/credential-required/);
    expect(moved.json().errors).toEqual([
      { path: 'credential', message: 'Base URL or authentication changed. Enter the credential again.' },
    ]);

    const asQuery = await send('PATCH', url, cookie, {
      config: { document: document({ auth: { type: 'query', param: 'key' } }) },
    });
    expect(asQuery.statusCode).toBe(400);

    // The same place, another column: saved.
    const edited = document();
    edited.people = { ...edited.people, columns: { ...edited.people.columns, payGroup: 'payGroup' } };
    const same = await send('PATCH', url, cookie, { config: { document: edited } });
    expect(same.statusCode).toBe(200);

    // Somewhere else with a credential: saved, and audited as a credential change.
    const withCredential = await send('PATCH', url, cookie, {
      config: { document: document({ baseUrl: 'https://elsewhere.example.test/api/v1' }) },
      credential: 'a-new-bamboo-api-key-11111111111',
    });
    expect(withCredential.statusCode).toBe(200);
  });

  it('has no host key to accept', async () => {
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE]);
    const source = (await createSource(cookie)).json();
    const response = await send('POST', `/api/admin/person-sources/${source.id}/host-key`, cookie, {
      fingerprint: 'SHA256:abc',
    });
    expect(response.statusCode).toBe(409);
  });

  it('imports people through the same preview and apply as an SFTP feed', async () => {
    const manager = bamboo.seedEmployee({ id: '40', firstName: 'Ada', lastName: 'Okafor', workEmail: 'ada@acme.test' });
    bamboo.seedEmployee({
      id: '41',
      firstName: 'Jane',
      lastName: 'Doe',
      workEmail: 'jane@acme.test',
      hireDate: '2021-09-01',
      department: 'Finance',
      supervisorEId: manager.id,
    });
    const cookie = await adminCookie([PERMISSIONS.SYNC_MANAGE, PERMISSIONS.SYNC_READ]);
    const source = (await createSource(cookie)).json();
    const mapped = await send('PUT', `/api/admin/person-sources/${source.id}/mappings`, cookie, { mappings });
    expect(mapped.statusCode).toBe(200);

    // The run is a preview: nothing is written until somebody applies it.
    const run = await previewImportRun(ctx.tenantId, testProvider, source.id);
    expect(run).toMatchObject({ status: 'previewed', recordsRead: 2, mappingFailures: 0 });
    expect(await withTenant(ctx.tenantId, (tx) => tx.person.count())).toBe(0);

    const preview = await send('GET', `/api/admin/person-import-runs/${run.id}`, cookie);
    const changes = preview.json().changes as { changeType: string; status: string }[];
    expect(changes.filter((change) => change.changeType === 'create_person')).toHaveLength(2);
    expect(changes.every((change) => change.status === 'proposed')).toBe(true);

    const applied = await send('POST', `/api/admin/person-import-runs/${run.id}/apply`, cookie);
    expect(applied.statusCode).toBe(200);

    const jane = await withTenant(ctx.tenantId, (tx) =>
      tx.person.findFirstOrThrow({ where: { externalId: '41' }, include: { contracts: true } }),
    );
    expect(jane).toMatchObject({ givenName: 'Jane', familyName: 'Doe', businessEmail: 'jane@acme.test', sourceId: source.id });
    expect(jane.contracts).toHaveLength(1);
    const ada = await withTenant(ctx.tenantId, (tx) => tx.person.findFirstOrThrow({ where: { externalId: '40' } }));
    expect(jane.contracts[0]).toMatchObject({ department: 'Finance', managerPersonId: ada.id, endDate: null });
    expect(jane.contracts[0]?.startDate.toISOString().slice(0, 10)).toBe('2021-09-01');

    // A leaver in the next read is proposed, not applied, and one of two
    // people leaving is past the source's threshold, so the run is held.
    bamboo.employees.get('41')!.terminationDate = '2024-11-30';
    const second = await previewImportRun(ctx.tenantId, testProvider, source.id);
    expect(second.status).toBe('blocked');
    const still = await withTenant(ctx.tenantId, (tx) =>
      tx.contract.findFirstOrThrow({ where: { personId: jane.id } }),
    );
    expect(still.endDate).toBeNull();
  });
});
