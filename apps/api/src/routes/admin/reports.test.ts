import { beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  EXPORT_JOB,
  PERMISSIONS,
  assignRole,
  createRole,
  createUser,
  hashPassword,
  issueApiToken,
  localMasterKeyProvider,
  recordEvent,
  revokeRole,
  runExportJob,
  setPasswordHash,
  type Permission,
} from '@syntra/core';
import { buildTestApp, createFakeScheduler, type FakeScheduler } from '../../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let scheduler: FakeScheduler;

const MASTER = localMasterKeyProvider(Buffer.alloc(32, 7));
const PASSWORD = 'a-long-enough-password';
const PASSWORD_HASH = await hashPassword(PASSWORD);

async function seedAdmin(login: string, permissions: Permission[]) {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login });
    await setPasswordHash(tx, user.id, PASSWORD_HASH);
    const role = await createRole(tx, `role-${login}`, permissions);
    await assignRole(tx, user.id, role.id);
    return { ...user, roleId: role.id };
  });
}

async function cookieFor(login: string) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: ctx.host },
    payload: { login, password: PASSWORD },
  });
  const token = res.cookies.find((c) => c.name === 'syntra_session')!.value;
  const up = await ctx.app.inject({
    method: 'POST',
    url: '/api/auth/elevate',
    headers: { host: ctx.host, cookie: `syntra_session=${token}` },
    payload: { password: PASSWORD },
  });
  return `syntra_session=${up.cookies.find((c) => c.name === 'syntra_session')!.value}`;
}

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, auth: string, payload?: unknown) =>
  ctx.app.inject({
    method,
    url,
    headers: auth.startsWith('Bearer ') ? { host: ctx.host, authorization: auth } : { host: ctx.host, cookie: auth },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const scheduleBody = (recipientUserIds: string[]) => ({
  name: 'Weekly failures',
  report: 'sign_in_failures',
  params: { days: 7 },
  cadence: 'weekly',
  time: '07:00',
  weekday: 1,
  recipientUserIds,
});

beforeEach(async () => {
  scheduler = createFakeScheduler();
  ctx = await buildTestApp({ scheduler: () => scheduler });
  await ctx.app.ready();
  await withTenant(ctx.tenantId, (tx) =>
    recordEvent(tx, {
      actorUserId: null,
      action: 'auth.login',
      targetType: 'User',
      targetId: null,
      outcome: 'failure',
      sourceIp: '203.0.113.10',
      payload: { login: '+danger', reason: 'unknown_login' },
    }),
  );
});

describe('the reports catalogue', () => {
  it('says per report what the caller may read and copy', async () => {
    await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    const res = await call('GET', '/api/admin/reports', await cookieFor('auditor'));
    expect(res.statusCode).toBe(200);
    const reports = res.json().reports as { id: string; readable: boolean; copyable: boolean }[];
    expect(reports.find((r) => r.id === 'sign_in_failures')).toMatchObject({ readable: true, copyable: true });
    expect(reports.find((r) => r.id === 'orphan_accounts')).toMatchObject({ readable: false, copyable: false });
    expect(res.json()).toMatchObject({ timeZone: 'UTC', rowLimit: 5000, scheduleLimit: 25, manageTimeZone: false });
  });
});

describe('running a report', () => {
  it('returns the rows to a reader and refuses one without the permission', async () => {
    await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    await seedAdmin('governor', [PERMISSIONS.GOVERN_READ]);
    const ok = await call('POST', '/api/admin/reports/run', await cookieFor('auditor'), {
      report: 'sign_in_failures',
      params: { days: 1 },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().rows).toEqual([expect.objectContaining({ event: 'auth.login', account: '+danger' })]);

    const refused = await call('POST', '/api/admin/reports/run', await cookieFor('governor'), {
      report: 'sign_in_failures',
      params: {},
    });
    expect(refused.statusCode).toBe(403);
  });

  it('rejects parameters the report does not take', async () => {
    await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    const res = await call('POST', '/api/admin/reports/run', await cookieFor('auditor'), {
      report: 'sign_in_failures',
      params: { days: 365 },
    });
    expect(res.statusCode).toBe(400);
  });

  it('answers 409 for a snapshot report before any snapshot is complete', async () => {
    await seedAdmin('governor', [PERMISSIONS.GOVERN_READ]);
    const res = await call('POST', '/api/admin/reports/run', await cookieFor('governor'), {
      report: 'orphan_accounts',
      params: {},
    });
    expect(res.statusCode).toBe(409);
  });

  it('refuses a machine token whose scopes do not cover the report', async () => {
    const svc = await seedAdmin('svc', [PERMISSIONS.AUDIT_READ, PERMISSIONS.DIRECTORY_READ]);
    const narrow = await withTenant(ctx.tenantId, (tx) =>
      issueApiToken(tx, { userId: svc.id, name: 'directory only', scopes: [PERMISSIONS.DIRECTORY_READ], expiresAt: null, createdBy: null }),
    );
    const res = await call('POST', '/api/admin/reports/run', `Bearer ${narrow.token}`, {
      report: 'sign_in_failures',
      params: {},
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('downloading a report', () => {
  it('queues a report export and serves it as neutralised CSV to the requester only', async () => {
    await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    await seedAdmin('other', [PERMISSIONS.AUDIT_READ]);
    const cookie = await cookieFor('auditor');
    const res = await call('POST', '/api/admin/reports/download', cookie, { report: 'sign_in_failures', params: {} });
    expect(res.statusCode).toBe(202);
    const created = res.json().export as { id: string; kind: string };
    expect(created.kind).toBe('report');
    expect(scheduler.enqueued).toEqual([{ name: EXPORT_JOB, data: { tenantId: ctx.tenantId, exportId: created.id } }]);

    await runExportJob(ctx.tenantId, created.id, MASTER);
    const download = await call('GET', `/api/admin/exports/${created.id}/download`, cookie);
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toMatch(/^text\/csv/);
    expect(download.body).toContain(`"'+danger"`);
    expect(download.body).not.toMatch(/,\+danger/);

    expect((await call('GET', `/api/admin/exports/${created.id}/download`, await cookieFor('other'))).statusCode).toBe(404);
  });
});

describe('schedules', () => {
  it('creates, lists, changes and deletes a schedule, and checks recipients', async () => {
    const auditor = await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    const outsider = await seedAdmin('outsider', [PERMISSIONS.DIRECTORY_READ]);
    const cookie = await cookieFor('auditor');

    const refused = await call('POST', '/api/admin/reports/schedules', cookie, scheduleBody([outsider.id]));
    expect(refused.statusCode).toBe(422);
    expect(refused.json().detail).toBe('Recipient outsider cannot receive this report: it needs the permission to export it.');

    const created = await call('POST', '/api/admin/reports/schedules', cookie, scheduleBody([auditor.id]));
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;

    const listed = await call('GET', '/api/admin/reports/schedules', cookie);
    expect(listed.json().schedules).toEqual([
      expect.objectContaining({ id, name: 'Weekly failures', time: '07:00', weekday: 1, owner: expect.objectContaining({ login: 'auditor' }) }),
    ]);
    // Somebody who cannot read the report does not see its schedule.
    expect((await call('GET', '/api/admin/reports/schedules', await cookieFor('outsider'))).json().schedules).toEqual([]);

    const changed = await call('PUT', `/api/admin/reports/schedules/${id}`, cookie, { ...scheduleBody([auditor.id]), cadence: 'daily' });
    expect(changed.statusCode).toBe(200);
    expect((await call('DELETE', `/api/admin/reports/schedules/${id}`, cookie)).statusCode).toBe(204);

    const audited = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: { startsWith: 'report.schedule.' } }, orderBy: { sequence: 'asc' } }),
    );
    expect(audited.map((e) => e.action)).toEqual(['report.schedule.create', 'report.schedule.update', 'report.schedule.delete']);
  });

  it('sets the time zone only for a tenant manager', async () => {
    await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    await seedAdmin('manager', [PERMISSIONS.TENANT_MANAGE]);
    expect(
      (await call('PUT', '/api/admin/reports/settings', await cookieFor('auditor'), { timeZone: 'Europe/Amsterdam' })).statusCode,
    ).toBe(403);
    const manager = await cookieFor('manager');
    expect((await call('PUT', '/api/admin/reports/settings', manager, { timeZone: 'Nowhere/Land' })).statusCode).toBe(400);
    const ok = await call('PUT', '/api/admin/reports/settings', manager, { timeZone: 'Europe/Amsterdam' });
    expect(ok.json()).toEqual({ timeZone: 'Europe/Amsterdam' });
  });
});

describe('opening a delivered result', () => {
  it('checks the reader\'s access again at open and audits it', async () => {
    const auditor = await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    const cookie = await cookieFor('auditor');
    const res = await call('POST', '/api/admin/reports/download', cookie, { report: 'sign_in_failures', params: {} });
    const exportId = res.json().export.id as string;
    await runExportJob(ctx.tenantId, exportId, MASTER);

    const open = await call('GET', `/api/admin/reports/results/${exportId}`, cookie);
    expect(open.statusCode).toBe(200);
    expect(open.json()).toMatchObject({ report: 'sign_in_failures', allowed: true, export: { status: 'ready' } });

    await withTenant(ctx.tenantId, (tx) => revokeRole(tx, auditor.id, auditor.roleId));
    const again = await call('GET', `/api/admin/reports/results/${exportId}`, cookie);
    expect(again.json()).toMatchObject({ allowed: false });
    expect((await call('GET', `/api/admin/exports/${exportId}/download`, cookie)).statusCode).toBe(403);

    const opens = await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'report.open' }, orderBy: { sequence: 'asc' } }),
    );
    expect(opens.map((e) => e.outcome)).toEqual(['success', 'failure']);
  });

  it('is not found for somebody else\'s result', async () => {
    await seedAdmin('auditor', [PERMISSIONS.AUDIT_READ]);
    await seedAdmin('other', [PERMISSIONS.AUDIT_READ]);
    const res = await call('POST', '/api/admin/reports/download', await cookieFor('auditor'), {
      report: 'sign_in_failures',
      params: {},
    });
    const exportId = res.json().export.id as string;
    expect((await call('GET', `/api/admin/reports/results/${exportId}`, await cookieFor('other'))).statusCode).toBe(404);
  });
});
