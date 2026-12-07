import { withTenant, type TenantClient } from '@syntra/db';
import type { ReportCadence, ReportId, ReportScheduleBody } from '@syntra/contracts';
import { recordEvent } from '../audit/audit-service.js';
import { enqueueOutbox } from '../automate/notify.js';
import {
  recordScheduledReportExport,
  runExportJob,
} from '../exports/export-service.js';
import { isValidTimeZone } from '../policy/time-window.js';
import { domainIsCovered, emailDomainOf, verifiedEmailDomains } from '../tenant/email-domains.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { isReportId, reportAuthority } from './report-service.js';

/**
 * Report schedules: a built-in report with fixed parameters, run daily,
 * weekly or monthly at a time in the tenant's time zone, and delivered to
 * named Syntra accounts.
 *
 * DELIVERY IS A LINK, NEVER THE DATA. Each recipient gets a `report` export of
 * their own, generated under THEIR authority as it stands at the run -- so a
 * department lead receives their department -- sealed, expiring and audited
 * by the export service exactly as an export they had asked for. The mail
 * says the report is ready and links to it in the console, where opening it
 * needs a sign-in and checks their access again.
 *
 * A recipient who is deactivated or loses the permission is STOPPED: nothing
 * more is generated for them, the stop is audited, and the schedule shows on
 * the incident list until somebody saves it again. An owner who is
 * deactivated or loses the permission SUSPENDS the whole schedule the same
 * way. The owner is whoever last saved the schedule.
 */

/** Schedules per tenant. */
export const REPORT_SCHEDULE_LIMIT = 25;
/** Hours a delivered result stays downloadable: the export service's maximum. */
export const REPORT_DELIVERY_TTL_HOURS = 72;
/** Due schedules one pass runs; the next pass, five minutes on, takes the rest. */
const DUE_BATCH = 10;

/** English report names, for the mail and the audit trail. The console has its own, translated. */
export const REPORT_TITLES: Record<ReportId, string> = {
  access_holders: 'Who has access',
  leavers_with_accounts: 'Leavers with enabled accounts',
  orphan_accounts: 'Accounts with no person',
  review_completion: 'Access review completion by reviewer',
  privileged_holders: 'Privileged access holders',
  sign_in_failures: 'Sign-in failures and lockouts',
};

export class ReportScheduleError extends Error {
  constructor(
    readonly code: 'not_found' | 'forbidden' | 'limit' | 'recipient' | 'time_zone',
    message: string,
  ) {
    super(message);
    this.name = 'ReportScheduleError';
  }
}

// ---- when ---------------------------------------------------------------------

export interface ScheduleTiming {
  cadence: ReportCadence;
  /** Minutes after local midnight. */
  minuteOfDay: number;
  /** 1 (Monday) .. 7 (Sunday). */
  weekday: number | null;
  /** 1..28. */
  monthDay: number | null;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

function zonedParts(instant: Date, zone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    // 'h23', not hour12 false: some ICU builds render midnight as 24.
    hourCycle: 'h23',
  }).formatToParts(instant);
  const value = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  return { year: value('year'), month: value('month'), day: value('day'), hour: value('hour'), minute: value('minute') };
}

/**
 * The instant a wall-clock time in `zone` names. Corrected twice against the
 * zone's offset, which settles across a daylight-saving change; a time that
 * does not exist that day (a spring-forward gap) lands on the hour after.
 */
function zonedInstant(zone: string, year: number, month: number, day: number, minuteOfDay: number): Date {
  const target = Date.UTC(year, month - 1, day, Math.floor(minuteOfDay / 60), minuteOfDay % 60);
  let guess = target;
  for (let i = 0; i < 2; i += 1) {
    const p = zonedParts(new Date(guess), zone);
    guess += target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  }
  return new Date(guess);
}

/** The first run strictly after `after`, in `zone`. */
export function nextReportRun(timing: ScheduleTiming, zone: string, after: Date): Date {
  const today = zonedParts(after, zone);
  // Two months of days always holds a monthly day 1..28.
  for (let offset = 0; offset < 64; offset += 1) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const isoWeekday = ((date.getUTCDay() + 6) % 7) + 1;
    if (timing.cadence === 'weekly' && isoWeekday !== timing.weekday) continue;
    if (timing.cadence === 'monthly' && date.getUTCDate() !== timing.monthDay) continue;
    const at = zonedInstant(zone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), timing.minuteOfDay);
    if (at.getTime() > after.getTime()) return at;
  }
  throw new Error('no run time found in the next 64 days');
}

const minuteOf = (time: string): number => {
  const [h, m] = time.split(':').map(Number);
  return h! * 60 + m!;
};

export const timeOf = (minuteOfDay: number): string =>
  `${String(Math.floor(minuteOfDay / 60)).padStart(2, '0')}:${String(minuteOfDay % 60).padStart(2, '0')}`;

// ---- tenant time zone -----------------------------------------------------------

export async function tenantTimeZone(tx: TenantClient, tenantId: string): Promise<string> {
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { timeZone: true } });
  const zone = tenant?.timeZone ?? 'UTC';
  return isValidTimeZone(zone) ? zone : 'UTC';
}

/**
 * Sets the zone schedules run in, and moves every schedule's next run onto it
 * -- a schedule saved for 07:00 keeps meaning 07:00 where the tenant is.
 */
export async function setTenantTimeZone(
  tenantId: string,
  input: { timeZone: string; actorUserId: string; sourceIp: string | null; now?: Date },
): Promise<string> {
  if (!isValidTimeZone(input.timeZone)) {
    throw new ReportScheduleError('time_zone', `Time zone "${input.timeZone}" is not recognised.`);
  }
  const now = input.now ?? new Date();
  return withTenant(tenantId, async (tx) => {
    const before = await tenantTimeZone(tx, tenantId);
    await tx.tenant.update({ where: { id: tenantId }, data: { timeZone: input.timeZone } });
    const schedules = await tx.reportSchedule.findMany({
      select: { id: true, cadence: true, minuteOfDay: true, weekday: true, monthDay: true },
    });
    for (const s of schedules) {
      await tx.reportSchedule.update({
        where: { id: s.id },
        data: { nextRunAt: nextReportRun({ ...s, cadence: s.cadence as ReportCadence }, input.timeZone, now) },
      });
    }
    await recordEvent(tx, {
      actorUserId: input.actorUserId,
      action: 'report.time_zone.update',
      targetType: 'Tenant',
      targetId: tenantId,
      outcome: 'success',
      sourceIp: input.sourceIp,
      payload: { from: before, to: input.timeZone, schedulesMoved: schedules.length },
    });
    return input.timeZone;
  });
}

// ---- read -----------------------------------------------------------------------

export interface ReportScheduleView {
  id: string;
  name: string;
  report: string;
  params: unknown;
  cadence: string;
  time: string;
  weekday: number | null;
  monthDay: number | null;
  enabled: boolean;
  owner: { userId: string; login: string | null; displayName: string | null };
  nextRunAt: Date;
  lastRunAt: Date | null;
  lastRunStatus: string | null;
  lastRunError: string | null;
  suspendedAt: Date | null;
  suspendedReason: string | null;
  recipients: {
    userId: string;
    login: string | null;
    displayName: string | null;
    stoppedAt: Date | null;
    stoppedReason: string | null;
  }[];
  updatedAt: Date;
}

/** Every schedule of a report the reader may read. */
export async function listReportSchedules(tx: TenantClient, readerUserId: string): Promise<ReportScheduleView[]> {
  const schedules = await tx.reportSchedule.findMany({
    include: { recipients: { orderBy: { createdAt: 'asc' } } },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  const readable = new Map<string, boolean>();
  const visible = [];
  for (const s of schedules) {
    if (!isReportId(s.report)) continue;
    if (!readable.has(s.report)) {
      readable.set(s.report, (await reportAuthority(tx, readerUserId, s.report, 'read')).allowed);
    }
    if (readable.get(s.report)) visible.push(s);
  }
  const userIds = [...new Set(visible.flatMap((s) => [s.ownerUserId, ...s.recipients.map((r) => r.userId)]))];
  const users =
    userIds.length === 0
      ? []
      : await tx.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, login: true, displayName: true },
        });
  const byId = new Map(users.map((u) => [u.id, u]));
  return visible.map((s) => ({
    id: s.id,
    name: s.name,
    report: s.report,
    params: s.params,
    cadence: s.cadence,
    time: timeOf(s.minuteOfDay),
    weekday: s.weekday,
    monthDay: s.monthDay,
    enabled: s.enabled,
    owner: {
      userId: s.ownerUserId,
      login: byId.get(s.ownerUserId)?.login ?? null,
      displayName: byId.get(s.ownerUserId)?.displayName ?? null,
    },
    nextRunAt: s.nextRunAt,
    lastRunAt: s.lastRunAt,
    lastRunStatus: s.lastRunStatus,
    lastRunError: s.lastRunError,
    suspendedAt: s.suspendedAt,
    suspendedReason: s.suspendedReason,
    recipients: s.recipients.map((r) => ({
      userId: r.userId,
      login: byId.get(r.userId)?.login ?? null,
      displayName: byId.get(r.userId)?.displayName ?? null,
      stoppedAt: r.stoppedAt,
      stoppedReason: r.stoppedReason,
    })),
    updatedAt: s.updatedAt,
  }));
}

// ---- write ----------------------------------------------------------------------

type RecipientProblem = 'not_found' | 'inactive' | 'no_email' | 'forbidden';

async function recipientProblem(
  tx: TenantClient,
  userId: string,
  report: ReportId,
): Promise<RecipientProblem | null> {
  const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true, email: true } });
  if (user === null) return 'not_found';
  if (user.status !== 'active') return 'inactive';
  if (user.email.trim() === '') return 'no_email';
  if (!(await reportAuthority(tx, userId, report, 'copy')).allowed) return 'forbidden';
  return null;
}

const RECIPIENT_MESSAGE: Record<RecipientProblem, string> = {
  not_found: 'is not an account in this tenant',
  inactive: 'is deactivated',
  no_email: 'has no email address',
  forbidden: 'cannot receive this report: it needs the permission to export it',
};

/**
 * Validates and writes a schedule. The saver becomes its owner, and must be
 * able to take a copy of the report themselves; every recipient must be an
 * active account that can too. Saving clears a suspension and every stopped
 * recipient, because all of them were just checked again.
 */
export async function saveReportSchedule(
  tenantId: string,
  input: {
    scheduleId: string | null;
    body: ReportScheduleBody;
    actorUserId: string;
    sourceIp: string | null;
    now?: Date;
  },
): Promise<string> {
  const now = input.now ?? new Date();
  const { body } = input;
  const report = body.report;
  return withTenant(tenantId, async (tx) => {
    const existing =
      input.scheduleId === null
        ? null
        : await tx.reportSchedule.findUnique({ where: { id: input.scheduleId }, include: { recipients: true } });
    if (input.scheduleId !== null && existing === null) {
      throw new ReportScheduleError('not_found', 'Schedule not found.');
    }
    // Changing a schedule needs the authority to take a copy of the report it
    // runs now AND of the one it will run.
    for (const id of new Set([report, ...(existing && isReportId(existing.report) ? [existing.report] : [])])) {
      if (!(await reportAuthority(tx, input.actorUserId, id, 'copy')).allowed) {
        throw new ReportScheduleError('forbidden', 'You need the permission to export this report to schedule it.');
      }
    }
    if (existing === null && (await tx.reportSchedule.count()) >= REPORT_SCHEDULE_LIMIT) {
      throw new ReportScheduleError(
        'limit',
        `This tenant has ${REPORT_SCHEDULE_LIMIT} schedules, the most allowed. Delete one first.`,
      );
    }
    for (const userId of body.recipientUserIds) {
      const problem = await recipientProblem(tx, userId, report);
      if (problem !== null) {
        const user = await tx.user.findUnique({ where: { id: userId }, select: { login: true } });
        throw new ReportScheduleError('recipient', `Recipient ${user?.login ?? userId} ${RECIPIENT_MESSAGE[problem]}.`);
      }
    }

    const timing: ScheduleTiming = {
      cadence: body.cadence,
      minuteOfDay: minuteOf(body.time),
      weekday: body.cadence === 'weekly' ? body.weekday : null,
      monthDay: body.cadence === 'monthly' ? body.monthDay : null,
    };
    const zone = await tenantTimeZone(tx, tenantId);
    const data = {
      name: body.name,
      report,
      params: body.params as never,
      cadence: timing.cadence,
      minuteOfDay: timing.minuteOfDay,
      weekday: timing.weekday,
      monthDay: timing.monthDay,
      enabled: body.enabled,
      ownerUserId: input.actorUserId,
      nextRunAt: nextReportRun(timing, zone, now),
      suspendedAt: null,
      suspendedReason: null,
    };

    let scheduleId: string;
    if (existing === null) {
      const created = await tx.reportSchedule.create({ data: { tenantId, ...data }, select: { id: true } });
      scheduleId = created.id;
    } else {
      scheduleId = existing.id;
      await tx.reportSchedule.update({ where: { id: scheduleId }, data });
      await tx.reportScheduleRecipient.deleteMany({
        where: { scheduleId, userId: { notIn: body.recipientUserIds } },
      });
      await tx.reportScheduleRecipient.updateMany({
        where: { scheduleId },
        data: { stoppedAt: null, stoppedReason: null },
      });
    }
    const kept = new Set(existing?.recipients.map((r) => r.userId) ?? []);
    const added = body.recipientUserIds.filter((id) => !kept.has(id));
    if (added.length > 0) {
      await tx.reportScheduleRecipient.createMany({
        data: added.map((userId) => ({ tenantId, scheduleId, userId })),
      });
    }

    await recordEvent(tx, {
      actorUserId: input.actorUserId,
      action: existing === null ? 'report.schedule.create' : 'report.schedule.update',
      targetType: 'ReportSchedule',
      targetId: scheduleId,
      outcome: 'success',
      sourceIp: input.sourceIp,
      payload: {
        name: body.name,
        report,
        params: body.params,
        cadence: timing.cadence,
        time: body.time,
        weekday: timing.weekday,
        monthDay: timing.monthDay,
        timeZone: zone,
        enabled: body.enabled,
        recipientUserIds: body.recipientUserIds,
        ...(existing === null
          ? {}
          : {
              previous: {
                name: existing.name,
                report: existing.report,
                params: existing.params,
                ownerUserId: existing.ownerUserId,
                recipientUserIds: existing.recipients.map((r) => r.userId),
              },
            }),
      },
    });
    return scheduleId;
  });
}

export async function deleteReportSchedule(
  tenantId: string,
  input: { scheduleId: string; actorUserId: string; sourceIp: string | null },
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const existing = await tx.reportSchedule.findUnique({
      where: { id: input.scheduleId },
      include: { recipients: { select: { userId: true } } },
    });
    if (existing === null) throw new ReportScheduleError('not_found', 'Schedule not found.');
    if (
      isReportId(existing.report) &&
      !(await reportAuthority(tx, input.actorUserId, existing.report, 'copy')).allowed
    ) {
      throw new ReportScheduleError('forbidden', 'You need the permission to export this report to delete its schedule.');
    }
    await tx.reportSchedule.delete({ where: { id: existing.id } });
    await recordEvent(tx, {
      actorUserId: input.actorUserId,
      action: 'report.schedule.delete',
      targetType: 'ReportSchedule',
      targetId: existing.id,
      outcome: 'success',
      sourceIp: input.sourceIp,
      payload: {
        name: existing.name,
        report: existing.report,
        params: existing.params,
        ownerUserId: existing.ownerUserId,
        recipientUserIds: existing.recipients.map((r) => r.userId),
      },
    });
  });
}

// ---- run ------------------------------------------------------------------------

export interface ReportDeliveryDeps {
  provider: MasterKeyProvider;
  /** The console's base URL, for the link in the mail. */
  publicUrl: string;
  now?: Date;
}

/** Where a delivered result opens in the console. */
export const reportResultPath = (exportId: string) => `/admin/reports/results/${exportId}`;

const mailDate = (d: Date, zone: string): string =>
  d.toLocaleString('en-GB', {
    timeZone: zone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });

/**
 * Runs every schedule that is due. Each is CLAIMED by moving its next run
 * forward conditionally on the value read, so two passes (two hosts, a retried
 * job) run a schedule once.
 */
export async function runDueReportSchedules(
  tenantId: string,
  deps: ReportDeliveryDeps,
): Promise<{ ran: number }> {
  const now = deps.now ?? new Date();
  const { zone, due } = await withTenant(tenantId, async (tx) => ({
    zone: await tenantTimeZone(tx, tenantId),
    due: await tx.reportSchedule.findMany({
      where: { enabled: true, suspendedAt: null, nextRunAt: { lte: now } },
      orderBy: { nextRunAt: 'asc' },
      take: DUE_BATCH,
    }),
  }));
  let ran = 0;
  for (const schedule of due) {
    const claimed = await withTenant(tenantId, (tx) =>
      tx.reportSchedule.updateMany({
        where: { id: schedule.id, nextRunAt: schedule.nextRunAt, enabled: true, suspendedAt: null },
        data: {
          nextRunAt: nextReportRun({ ...schedule, cadence: schedule.cadence as ReportCadence }, zone, now),
          lastRunAt: now,
        },
      }),
    );
    if (claimed.count !== 1) continue;
    await deliverReportSchedule(tenantId, schedule.id, { ...deps, now }, zone);
    ran += 1;
  }
  return { ran };
}

/** One run of one schedule. Never throws for a delivery's own failure: it is recorded on the schedule. */
export async function deliverReportSchedule(
  tenantId: string,
  scheduleId: string,
  deps: ReportDeliveryDeps,
  zone: string,
): Promise<'delivered' | 'partial' | 'failed' | 'no_recipients' | 'suspended'> {
  const now = deps.now ?? new Date();
  const loaded = await withTenant(tenantId, async (tx) => {
    const schedule = await tx.reportSchedule.findUnique({ where: { id: scheduleId }, include: { recipients: true } });
    if (schedule === null || !isReportId(schedule.report)) return null;
    const owner = await tx.user.findUnique({ where: { id: schedule.ownerUserId }, select: { status: true } });
    const ownerAllowed =
      owner?.status === 'active' &&
      (await reportAuthority(tx, schedule.ownerUserId, schedule.report, 'copy')).allowed;
    return { schedule, report: schedule.report, ownerActive: owner?.status === 'active', ownerAllowed };
  });
  if (loaded === null) return 'failed';
  const { schedule, report } = loaded;

  // THE OWNER FIRST. A schedule keeps running under somebody's name; when that
  // somebody can no longer run it, nothing is generated for anybody.
  if (!loaded.ownerAllowed) {
    const reason = loaded.ownerActive ? 'owner_forbidden' : 'owner_inactive';
    await withTenant(tenantId, async (tx) => {
      await tx.reportSchedule.update({
        where: { id: schedule.id },
        data: {
          suspendedAt: now,
          suspendedReason: reason,
          lastRunStatus: 'failed',
          lastRunError:
            reason === 'owner_inactive'
              ? 'Suspended: owner is deactivated. Save the schedule to take it over.'
              : 'Suspended: owner no longer has the permission to export this report. Save the schedule to take it over.',
        },
      });
      await recordEvent(tx, {
        actorUserId: null,
        action: 'report.schedule.suspend',
        targetType: 'ReportSchedule',
        targetId: schedule.id,
        outcome: 'failure',
        sourceIp: null,
        payload: { name: schedule.name, report, reason, ownerUserId: schedule.ownerUserId },
      });
    });
    return 'suspended';
  }

  const verified = await withTenant(tenantId, (tx) => verifiedEmailDomains(tx));
  let delivered = 0;
  let failed = 0;
  const errors: string[] = [];

  for (const recipient of schedule.recipients) {
    if (recipient.stoppedAt !== null) continue;
    const check = await withTenant(tenantId, async (tx) => ({
      problem: await recipientProblem(tx, recipient.userId, report),
      user: await tx.user.findUnique({
        where: { id: recipient.userId },
        select: { login: true, email: true, displayName: true },
      }),
    }));

    // STOPPED, not skipped: a deactivated account or a lost permission is not
    // a bad night, and nothing more is generated for them until somebody
    // saves the schedule again.
    if (check.problem !== null && check.problem !== 'no_email') {
      const reason = check.problem === 'forbidden' ? 'forbidden' : 'inactive';
      await withTenant(tenantId, async (tx) => {
        await tx.reportScheduleRecipient.update({
          where: { id: recipient.id },
          data: { stoppedAt: now, stoppedReason: reason },
        });
        await recordEvent(tx, {
          actorUserId: null,
          action: 'report.delivery.stop',
          targetType: 'ReportSchedule',
          targetId: schedule.id,
          outcome: 'failure',
          sourceIp: null,
          payload: { name: schedule.name, report, recipientUserId: recipient.userId, reason },
        });
      });
      continue;
    }

    const user = check.user!;
    const domain = emailDomainOf(user.email);
    const deliverable = check.problem === null && domain !== null && domainIsCovered(domain, verified);
    if (!deliverable) {
      failed += 1;
      const message =
        check.problem === 'no_email'
          ? `Email to ${user.login} not sent: the account has no email address.`
          : `Email to ${user.login} not sent: domain ${domain ?? user.email} is not verified.`;
      errors.push(message);
      await withTenant(tenantId, (tx) =>
        recordEvent(tx, {
          actorUserId: null,
          action: 'report.deliver',
          targetType: 'ReportSchedule',
          targetId: schedule.id,
          outcome: 'failure',
          sourceIp: null,
          payload: {
            name: schedule.name,
            report,
            recipientUserId: recipient.userId,
            reason: check.problem === 'no_email' ? 'no_email' : 'email_domain_not_verified',
          },
        }),
      );
      continue;
    }

    let exportId: string | null = null;
    let status: string | null;
    try {
      exportId = await recordScheduledReportExport(tenantId, {
        scheduleId: schedule.id,
        recipientUserId: recipient.userId,
        report,
        params: (schedule.params ?? {}) as Record<string, unknown>,
        ttlHours: REPORT_DELIVERY_TTL_HOURS,
      });
      status = await runExportJob(tenantId, exportId, deps.provider, () => new Date());
    } catch (cause) {
      status = null;
      errors.push(`Report for ${user.login} not generated: ${cause instanceof Error ? cause.message : String(cause)}`);
    }

    if (status !== 'ready' || exportId === null) {
      failed += 1;
      if (exportId !== null) {
        const row = await withTenant(tenantId, (tx) =>
          tx.dataExport.findUnique({ where: { id: exportId! }, select: { error: true } }),
        );
        errors.push(`Report for ${user.login} not generated: ${row?.error ?? 'generation stopped'}`);
      }
      await withTenant(tenantId, (tx) =>
        recordEvent(tx, {
          actorUserId: null,
          action: 'report.deliver',
          targetType: 'ReportSchedule',
          targetId: schedule.id,
          outcome: 'failure',
          sourceIp: null,
          payload: { name: schedule.name, report, recipientUserId: recipient.userId, exportId, reason: 'not_generated' },
        }),
      );
      continue;
    }

    await withTenant(tenantId, async (tx) => {
      const result = await tx.dataExport.findUniqueOrThrow({
        where: { id: exportId! },
        select: { rowCount: true, truncated: true, expiresAt: true },
      });
      await enqueueOutbox(tx, [
        {
          template: 'report-ready',
          to: user.email,
          userId: recipient.userId,
          requestId: null,
          vars: {
            displayName: user.displayName,
            scheduleName: schedule.name,
            reportTitle: REPORT_TITLES[report],
            rowCount: String(result.rowCount ?? 0),
            truncatedNote: result.truncated ? ' Truncated: the result holds the first rows only.' : '',
            resultUrl: `${deps.publicUrl.replace(/\/$/, '')}${reportResultPath(exportId!)}`,
            expiresAt: result.expiresAt === null ? '' : mailDate(result.expiresAt, zone),
          },
        },
      ]);
      await recordEvent(tx, {
        actorUserId: null,
        action: 'report.deliver',
        targetType: 'ReportSchedule',
        targetId: schedule.id,
        outcome: 'success',
        sourceIp: null,
        payload: {
          name: schedule.name,
          report,
          recipientUserId: recipient.userId,
          exportId,
          rowCount: result.rowCount,
          truncated: result.truncated,
        },
      });
    });
    delivered += 1;
  }

  const outcome =
    delivered + failed === 0 ? 'no_recipients' : failed === 0 ? 'delivered' : delivered === 0 ? 'failed' : 'partial';
  await withTenant(tenantId, (tx) =>
    tx.reportSchedule.updateMany({
      where: { id: schedule.id },
      data: { lastRunStatus: outcome, lastRunError: errors.length === 0 ? null : errors.slice(0, 5).join(' ').slice(0, 1000) },
    }),
  );
  return outcome;
}

// ---- incidents ------------------------------------------------------------------

/** Schedules that stopped delivering to somebody, for the incident list. */
export async function stoppedReportSchedules(tx: TenantClient): Promise<
  { id: string; name: string; suspendedReason: string | null; stopped: { login: string; reason: string }[]; at: Date }[]
> {
  const schedules = await tx.reportSchedule.findMany({
    where: {
      enabled: true,
      OR: [{ suspendedAt: { not: null } }, { recipients: { some: { stoppedAt: { not: null } } } }],
    },
    include: { recipients: { where: { stoppedAt: { not: null } } } },
    orderBy: { updatedAt: 'desc' },
    take: 50,
  });
  const userIds = [...new Set(schedules.flatMap((s) => s.recipients.map((r) => r.userId)))];
  const users =
    userIds.length === 0
      ? []
      : await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, login: true } });
  const login = new Map(users.map((u) => [u.id, u.login]));
  return schedules.map((s) => {
    const stoppedAts = s.recipients.map((r) => r.stoppedAt!.getTime());
    const at = new Date(Math.max(s.suspendedAt?.getTime() ?? 0, ...stoppedAts));
    return {
      id: s.id,
      name: s.name,
      suspendedReason: s.suspendedReason,
      stopped: s.recipients.map((r) => ({ login: login.get(r.userId) ?? r.userId, reason: r.stoppedReason ?? 'inactive' })),
      at,
    };
  });
}
