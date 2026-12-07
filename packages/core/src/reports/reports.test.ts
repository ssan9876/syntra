import { randomBytes } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { recordEvent } from '../audit/audit-service.js';
import { createUser } from '../directory/user-service.js';
import { downloadExport } from '../exports/export-service.js';
import { listIncidents } from '../health/incidents.js';
import { PERMISSIONS } from '../rbac/permissions.js';
import { assignRole, createRole, revokeRole } from '../rbac/rbac-service.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { REPORTS } from './definitions.js';
import { ReportRefusedError, reportCsv, runReportFor, type ReportResult } from './report-service.js';
import {
  REPORT_SCHEDULE_LIMIT,
  ReportScheduleError,
  deliverReportSchedule,
  nextReportRun,
  reportResultPath,
  runDueReportSchedules,
  saveReportSchedule,
  setTenantTimeZone,
} from './schedule-service.js';

const provider = localMasterKeyProvider(randomBytes(32));
const PUBLIC_URL = 'https://id.acme.test';

describe('nextReportRun', () => {
  it('runs daily at the time in the zone, across a daylight-saving change', () => {
    const timing = { cadence: 'daily' as const, minuteOfDay: 7 * 60, weekday: null, monthDay: null };
    // 07:00 in Amsterdam is 06:00 UTC in winter and 05:00 UTC in summer.
    expect(nextReportRun(timing, 'Europe/Amsterdam', new Date('2026-03-28T12:00:00Z')).toISOString()).toBe(
      '2026-03-29T05:00:00.000Z',
    );
    expect(nextReportRun(timing, 'Europe/Amsterdam', new Date('2026-12-06T05:59:00Z')).toISOString()).toBe(
      '2026-12-06T06:00:00.000Z',
    );
    expect(nextReportRun(timing, 'Europe/Amsterdam', new Date('2026-12-06T06:00:00Z')).toISOString()).toBe(
      '2026-12-07T06:00:00.000Z',
    );
  });

  it('runs weekly on the weekday and monthly on the day', () => {
    // 6 Dec 2026 is a Sunday.
    const after = new Date('2026-12-06T10:00:00Z');
    expect(
      nextReportRun({ cadence: 'weekly', minuteOfDay: 8 * 60, weekday: 1, monthDay: null }, 'UTC', after).toISOString(),
    ).toBe('2026-12-07T08:00:00.000Z');
    expect(
      nextReportRun({ cadence: 'monthly', minuteOfDay: 0, weekday: null, monthDay: 1 }, 'UTC', after).toISOString(),
    ).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('reportCsv', () => {
  const result = (rows: ReportResult['rows'], truncated = false): ReportResult => ({
    report: 'sign_in_failures',
    columns: [
      { key: 'account', type: 'text' },
      { key: 'reason', type: 'text' },
    ],
    rows,
    truncated,
    rowLimit: 2,
    asOf: '2026-12-06T10:00:00.000Z',
    snapshotId: null,
    withheldForScope: 0,
  });

  it('neutralises every cell a spreadsheet would read as a formula', () => {
    const csv = reportCsv(
      result([
        { account: '=HYPERLINK("http://x")', reason: '+1' },
        { account: '-2', reason: '@SUM(A1)' },
        { account: '\tcmd', reason: 'plain' },
      ]),
    );
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('report,as_of,truncated,account,reason');
    expect(lines[1]).toBe('sign_in_failures,2026-12-06T10:00:00.000Z,false,"\'=HYPERLINK(""http://x"")","\'+1"');
    expect(lines[2]).toContain(`"'-2","'@SUM(A1)"`);
    expect(lines[3]).toContain(`"'\tcmd",plain`);
  });

  it('marks a truncated result on every row and an empty one as such', () => {
    const truncated = reportCsv(result([{ account: 'a', reason: null }], true));
    expect(truncated.trim().split('\n')[1]).toContain('true: first 2 rows only');
    expect(reportCsv(result([])).trim().split('\n')[1]).toContain('no rows');
  });
});

// ---- against the database -------------------------------------------------------

let tenantId: string;
let auditor: string;
let outsider: string;
let governor: string;
let auditorRole: string;

const actions = () =>
  withTenant(tenantId, async (tx) =>
    (await tx.auditEvent.findMany({ orderBy: { sequence: 'asc' } })).map((e) => `${e.action}:${e.outcome}`),
  );

beforeEach(async () => {
  await resetDatabase();
  tenantId = (await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } })).id;
  await withTenant(tenantId, async (tx) => {
    auditor = (await createUser(tx, { login: 'auditor', email: 'auditor@acme.test', displayName: 'Auditor' })).id;
    outsider = (await createUser(tx, { login: 'outsider', email: 'outsider@acme.test', displayName: 'Outsider' })).id;
    governor = (await createUser(tx, { login: 'governor', email: 'governor@acme.test', displayName: 'Governor' })).id;
    auditorRole = (await createRole(tx, 'Auditor', [PERMISSIONS.AUDIT_READ])).id;
    await assignRole(tx, auditor, auditorRole);
    const reader = await createRole(tx, 'Governance reader', [PERMISSIONS.GOVERN_READ]);
    await assignRole(tx, governor, reader.id);
    await tx.emailDomain.create({
      data: { tenantId, domain: 'acme.test', verificationToken: 'token', verifiedAt: new Date() },
    });
    // Three failed sign-ins: one for a known account, one for a login nobody
    // holds whose name is a formula, and a lockout.
    await recordEvent(tx, {
      actorUserId: outsider,
      action: 'auth.login',
      targetType: 'User',
      targetId: outsider,
      outcome: 'failure',
      sourceIp: '203.0.113.9',
      payload: { reason: 'invalid_password' },
    });
    await recordEvent(tx, {
      actorUserId: null,
      action: 'auth.login',
      targetType: 'User',
      targetId: null,
      outcome: 'failure',
      sourceIp: '203.0.113.10',
      payload: { login: '=cmd()', reason: 'unknown_login' },
    });
    await recordEvent(tx, {
      actorUserId: null,
      action: 'auth.lockout',
      targetType: 'User',
      targetId: outsider,
      outcome: 'failure',
      sourceIp: '203.0.113.9',
      payload: { lockedUntil: '2999-01-01T00:00:00.000Z' },
    });
    // A success is not a failure.
    await recordEvent(tx, {
      actorUserId: auditor,
      action: 'auth.login',
      targetType: 'User',
      targetId: auditor,
      outcome: 'success',
      sourceIp: '203.0.113.11',
      payload: {},
    });
  });
});

describe('running a report', () => {
  it('returns the failures to an audit reader and records the run', async () => {
    const result = await runReportFor(tenantId, {
      report: 'sign_in_failures',
      params: { days: 7 },
      userId: auditor,
      sourceIp: '198.51.100.1',
    });
    expect(result.columns.map((c) => c.key)).toEqual(REPORTS.sign_in_failures.columns.map((c) => c.key));
    expect(result.rows.map((r) => [r.event, r.account])).toEqual([
      ['auth.lockout', 'outsider'],
      ['auth.login', '=cmd()'],
      ['auth.login', 'outsider'],
    ]);
    expect(result.rows[0]!.locked_until).toBe('2999-01-01T00:00:00.000Z');
    expect(result.truncated).toBe(false);
    expect((await actions()).at(-1)).toBe('report.run:success');
    expect(reportCsv(result)).toContain(`"'=cmd()"`);
  });

  it('refuses a reader without the permission, and records the refusal', async () => {
    await expect(
      runReportFor(tenantId, { report: 'sign_in_failures', params: {}, userId: outsider, sourceIp: null }),
    ).rejects.toBeInstanceOf(ReportRefusedError);
    // A Governance reader cannot read the audit log through a report either.
    await expect(
      runReportFor(tenantId, { report: 'sign_in_failures', params: {}, userId: governor, sourceIp: null }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      runReportFor(tenantId, { report: 'orphan_accounts', params: {}, userId: auditor, sourceIp: null }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect((await actions()).filter((a) => a.startsWith('report.run'))).toEqual([
      'report.run:failure',
      'report.run:failure',
      'report.run:failure',
    ]);
  });

  it('says so when no snapshot is complete yet', async () => {
    await expect(
      runReportFor(tenantId, { report: 'orphan_accounts', params: {}, userId: governor, sourceIp: null }),
    ).rejects.toMatchObject({ code: 'no_snapshot' });
  });

  it('stops at the row limit and marks the result truncated', async () => {
    const output = await REPORTS.sign_in_failures.run({
      tenantId,
      params: { days: 7 },
      scope: { kind: 'tenant' },
      limit: 2,
      now: new Date(),
    });
    expect(output.rows).toHaveLength(2);
    expect(output.truncated).toBe(true);
  });
});

// ---- schedules --------------------------------------------------------------------

const body = (recipientUserIds: string[], over: Record<string, unknown> = {}) => ({
  name: 'Weekly failures',
  report: 'sign_in_failures' as const,
  params: { days: 7 },
  cadence: 'weekly' as const,
  time: '07:00',
  weekday: 1,
  monthDay: null,
  enabled: true,
  recipientUserIds,
  ...over,
});

const save = (recipients: string[], scheduleId: string | null = null, actor = auditor) =>
  saveReportSchedule(tenantId, { scheduleId, body: body(recipients), actorUserId: actor, sourceIp: null });

describe('saving a schedule', () => {
  it('needs the saver and every recipient to hold the permission', async () => {
    await expect(save([auditor], null, outsider)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(save([outsider])).rejects.toThrow(/Recipient outsider cannot receive this report/);
    const id = await save([auditor]);
    const row = await withTenant(tenantId, (tx) => tx.reportSchedule.findUniqueOrThrow({ where: { id } }));
    expect(row.ownerUserId).toBe(auditor);
    expect(row.minuteOfDay).toBe(420);
    expect((await actions()).at(-1)).toBe('report.schedule.create:success');
  });

  it('keeps to the per-tenant limit', async () => {
    await withTenant(tenantId, (tx) =>
      tx.reportSchedule.createMany({
        data: Array.from({ length: REPORT_SCHEDULE_LIMIT }, (_, i) => ({
          tenantId,
          name: `s${i}`,
          report: 'sign_in_failures',
          params: {},
          cadence: 'daily',
          minuteOfDay: 0,
          ownerUserId: auditor,
          nextRunAt: new Date('2999-01-01T00:00:00Z'),
        })),
      }),
    );
    await expect(save([auditor])).rejects.toBeInstanceOf(ReportScheduleError);
    await expect(save([auditor])).rejects.toMatchObject({ code: 'limit' });
  });

  it('moves the next run when the tenant time zone changes', async () => {
    const id = await save([auditor]);
    await setTenantTimeZone(tenantId, {
      timeZone: 'America/New_York',
      actorUserId: auditor,
      sourceIp: null,
      now: new Date('2026-12-06T10:00:00Z'),
    });
    const row = await withTenant(tenantId, (tx) => tx.reportSchedule.findUniqueOrThrow({ where: { id } }));
    // Monday 7 Dec, 07:00 in New York.
    expect(row.nextRunAt.toISOString()).toBe('2026-12-07T12:00:00.000Z');
    await expect(
      setTenantTimeZone(tenantId, { timeZone: 'Mars/Olympus', actorUserId: auditor, sourceIp: null }),
    ).rejects.toMatchObject({ code: 'time_zone' });
  });
});

describe('delivering a schedule', () => {
  it('stores a sealed result per recipient and mails a link, never the rows', async () => {
    const id = await save([auditor]);
    await withTenant(tenantId, (tx) =>
      tx.reportSchedule.update({ where: { id }, data: { nextRunAt: new Date(Date.now() - 1000) } }),
    );
    expect(await runDueReportSchedules(tenantId, { provider, publicUrl: PUBLIC_URL })).toEqual({ ran: 1 });
    // Claimed: a second pass does not run it again.
    expect(await runDueReportSchedules(tenantId, { provider, publicUrl: PUBLIC_URL })).toEqual({ ran: 0 });

    const { exported, mail, schedule } = await withTenant(tenantId, async (tx) => ({
      exported: await tx.dataExport.findMany({ where: { reportScheduleId: id } }),
      mail: await tx.notificationOutbox.findMany({ where: { template: 'report-ready' } }),
      schedule: await tx.reportSchedule.findUniqueOrThrow({ where: { id } }),
    }));
    expect(schedule.lastRunStatus).toBe('delivered');
    expect(exported).toHaveLength(1);
    expect(exported[0]!.status).toBe('ready');
    expect(exported[0]!.requestedByUserId).toBe(auditor);
    expect(exported[0]!.rowCount).toBe(3);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toBe('auditor@acme.test');
    const vars = mail[0]!.vars as Record<string, string>;
    expect(vars.resultUrl).toBe(`${PUBLIC_URL}${reportResultPath(exported[0]!.id)}`);
    expect(JSON.stringify(vars)).not.toContain('outsider');

    // The recipient downloads it as any export: only they, and the cells are safe.
    const file = await downloadExport(tenantId, { exportId: exported[0]!.id, userId: auditor, provider, sourceIp: null });
    expect(file.body.toString('utf8')).toContain(`"'=cmd()"`);
    expect(await actions()).toContain('report.deliver:success');
  });

  it('stops a recipient who lost the permission, and raises one incident', async () => {
    const reader = await withTenant(tenantId, async (tx) => {
      const id = (await createUser(tx, { login: 'reader', email: 'reader@acme.test', displayName: 'Reader' })).id;
      await assignRole(tx, id, auditorRole);
      return id;
    });
    const id = await save([auditor, reader]);
    await withTenant(tenantId, (tx) => revokeRole(tx, reader, auditorRole));

    expect(await deliverReportSchedule(tenantId, id, { provider, publicUrl: PUBLIC_URL }, 'UTC')).toBe('delivered');
    const recipients = await withTenant(tenantId, (tx) =>
      tx.reportScheduleRecipient.findMany({ where: { scheduleId: id } }),
    );
    expect(recipients.find((r) => r.userId === reader)?.stoppedReason).toBe('forbidden');
    expect(recipients.find((r) => r.userId === auditor)?.stoppedAt).toBeNull();
    expect(await actions()).toContain('report.delivery.stop:failure');

    // A second run generates nothing more for them.
    await deliverReportSchedule(tenantId, id, { provider, publicUrl: PUBLIC_URL }, 'UTC');
    const forReader = await withTenant(tenantId, (tx) =>
      tx.dataExport.count({ where: { reportScheduleId: id, requestedByUserId: reader } }),
    );
    expect(forReader).toBe(0);

    const incidents = (await withTenant(tenantId, (tx) => listIncidents(tx, new Date()))).filter(
      (i) => i.kind === 'report_delivery_stopped',
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.detail).toBe('Schedule "Weekly failures": reader: no permission to export the report. Edit the schedule and save it.');

    // Saving again checks everybody and clears the stop: here the reader is refused.
    await expect(save([auditor, reader], id)).rejects.toMatchObject({ code: 'recipient' });
    await save([auditor], id);
    const cleared = (await withTenant(tenantId, (tx) => listIncidents(tx, new Date()))).filter(
      (i) => i.kind === 'report_delivery_stopped',
    );
    expect(cleared).toEqual([]);
  });

  it('suspends the schedule when its owner is deactivated', async () => {
    const id = await save([auditor]);
    await withTenant(tenantId, (tx) => tx.user.update({ where: { id: auditor }, data: { status: 'inactive' } }));
    expect(await deliverReportSchedule(tenantId, id, { provider, publicUrl: PUBLIC_URL }, 'UTC')).toBe('suspended');
    const { schedule, exports } = await withTenant(tenantId, async (tx) => ({
      schedule: await tx.reportSchedule.findUniqueOrThrow({ where: { id } }),
      exports: await tx.dataExport.count({ where: { reportScheduleId: id } }),
    }));
    expect(schedule.suspendedReason).toBe('owner_inactive');
    expect(exports).toBe(0);
    // Suspended schedules are not picked up by the pass.
    await withTenant(tenantId, (tx) =>
      tx.reportSchedule.update({ where: { id }, data: { nextRunAt: new Date(Date.now() - 1000) } }),
    );
    expect(await runDueReportSchedules(tenantId, { provider, publicUrl: PUBLIC_URL })).toEqual({ ran: 0 });
  });

  it('records a delivery failure for an address outside the verified domains', async () => {
    const id = await save([auditor]);
    await withTenant(tenantId, (tx) => tx.emailDomain.deleteMany({}));
    expect(await deliverReportSchedule(tenantId, id, { provider, publicUrl: PUBLIC_URL }, 'UTC')).toBe('failed');
    const schedule = await withTenant(tenantId, (tx) => tx.reportSchedule.findUniqueOrThrow({ where: { id } }));
    expect(schedule.lastRunError).toBe('Email to auditor not sent: domain acme.test is not verified.');
  });
});
