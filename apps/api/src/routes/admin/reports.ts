import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  REPORT_IDS,
  idParam,
  reportOptionsQuery,
  reportRequest,
  reportScheduleBody,
  reportSettingsBody,
  type ReportId,
} from '@syntra/contracts';
import {
  ExportRefusedError,
  JobNotQueuedError,
  PERMISSIONS,
  REPORTS,
  REPORT_ROW_LIMIT,
  REPORT_SCHEDULE_LIMIT,
  ReportRefusedError,
  ReportScheduleError,
  SnapshotNotReadableError,
  deleteReportSchedule,
  exportPermissions,
  governReadScope,
  hasPermission,
  isReportId,
  listReportSchedules,
  readExport,
  readableSnapshot,
  recordEvent,
  reportAuthority,
  reportExportParams,
  reportPermissions,
  requestExport,
  runReportFor,
  saveReportSchedule,
  setTenantTimeZone,
  tenantTimeZone,
  type Scheduler,
} from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import { tokenScopeAllows } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';
import { exportProblem, schedulerOr503 } from './exports.js';

/**
 * Built-in reports: run now, download as CSV, deliver on a schedule.
 *
 * No route-level `requirePermission`, as for exports: what a report needs
 * depends on WHICH report -- `govern.read` (with its org-unit scope) for the
 * Govern reports, `audit.read` for sign-in failures -- and Core's
 * `reportAuthority` decides it. The route adds a machine token's own scopes,
 * which must cover every permission the report needs.
 */

const REPORT_STATUS: Record<ReportRefusedError['code'], number> = {
  forbidden: 403,
  no_snapshot: 409,
  invalid: 400,
};

const SCHEDULE_STATUS: Record<ReportScheduleError['code'], number> = {
  not_found: 404,
  forbidden: 403,
  limit: 409,
  recipient: 422,
  time_zone: 400,
};

function problemFor(cause: unknown): unknown {
  if (cause instanceof ReportRefusedError) {
    return new ProblemError(REPORT_STATUS[cause.code], `report-${cause.code.replace(/_/g, '-')}`, 'Report refused', cause.message);
  }
  if (cause instanceof ReportScheduleError) {
    return new ProblemError(SCHEDULE_STATUS[cause.code], `report-schedule-${cause.code.replace(/_/g, '-')}`, 'Schedule not saved', cause.message);
  }
  if (cause instanceof ExportRefusedError) return exportProblem(cause);
  return cause;
}

function assertTokenAllows(request: FastifyRequest, permissions: readonly string[]): void {
  const missing = permissions.filter((p) => !tokenScopeAllows(request, p as never));
  if (missing.length > 0) {
    throw new ProblemError(403, 'forbidden', 'Forbidden', `Requires ${missing.join(' and ')}`);
  }
}

export async function registerAdminReportRoutes(
  app: FastifyInstance,
  options: { scheduler?: () => Scheduler | null } = {},
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  /** The catalogue, with what the caller may do with each report. */
  app.get('/reports', async (request) => {
    const userId = request.session.userId;
    return request.db(async (tx) => {
      const reports = [];
      for (const id of REPORT_IDS) {
        const read = await reportAuthority(tx, userId, id, 'read');
        const copy = read.allowed ? await reportAuthority(tx, userId, id, 'copy') : read;
        reports.push({
          id,
          family: REPORTS[id].family,
          source: REPORTS[id].source,
          columns: REPORTS[id].columns,
          readable: read.allowed && reportPermissions(id, 'read').every((p) => tokenScopeAllows(request, p)),
          copyable: copy.allowed && reportPermissions(id, 'copy').every((p) => tokenScopeAllows(request, p)),
        });
      }
      return {
        reports,
        timeZone: await tenantTimeZone(tx, request.tenantId),
        rowLimit: REPORT_ROW_LIMIT,
        scheduleLimit: REPORT_SCHEDULE_LIMIT,
        manageTimeZone: await hasPermission(tx, userId, PERMISSIONS.TENANT_MANAGE),
      };
    });
  });

  /** Choices for a report's parameters and a schedule's recipients. */
  app.get('/reports/options', async (request) => {
    const query = reportOptionsQuery.parse(request.query);
    const userId = request.session.userId;
    if (query.kind === 'accounts') {
      // Whoever may schedule some report may pick its recipients: logins and
      // names, never addresses.
      const allowed = await request.db(async (tx) => {
        for (const id of REPORT_IDS) {
          if ((await reportAuthority(tx, userId, id, 'copy')).allowed) return true;
        }
        return false;
      });
      if (!allowed) throw new ProblemError(403, 'forbidden', 'Forbidden', 'Requires the permission to export a report');
      const q = query.q ?? '';
      const accounts = await request.db((tx) =>
        tx.user.findMany({
          where: {
            status: 'active',
            ...(q === ''
              ? {}
              : {
                  OR: [
                    { login: { contains: q, mode: 'insensitive' } },
                    { displayName: { contains: q, mode: 'insensitive' } },
                  ],
                }),
          },
          select: { id: true, login: true, displayName: true },
          orderBy: { login: 'asc' },
          take: 20,
        }),
      );
      return { options: accounts.map((a) => ({ id: a.id, label: `${a.displayName} (${a.login})` })) };
    }

    // Systems, resources and campaigns are Govern objects: `govern.read`.
    const scope = await request.db((tx) => governReadScope(tx, userId));
    if (scope.kind === 'none' || !tokenScopeAllows(request, PERMISSIONS.GOVERN_READ)) {
      throw new ProblemError(403, 'forbidden', 'Forbidden', 'Requires govern.read');
    }
    if (query.kind === 'systems') {
      const targets = await request.db((tx) =>
        tx.targetSystem.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      );
      return { options: [{ id: 'syntra', label: 'Syntra' }, ...targets.map((t) => ({ id: t.id, label: t.name }))] };
    }
    if (query.kind === 'campaigns') {
      const campaigns = await request.db((tx) =>
        tx.campaign.findMany({
          select: { id: true, name: true, status: true },
          orderBy: [{ dueAt: 'desc' }],
          take: 100,
        }),
      );
      return { options: campaigns.map((c) => ({ id: c.id, label: `${c.name} (${c.status})` })) };
    }
    // Resources: what the latest snapshot holds in the system. Names of
    // applications, groups and entitlements; no person.
    if (query.systemId === undefined) {
      throw new ProblemError(400, 'invalid-request', 'Invalid request', 'systemId is required');
    }
    const systemId = query.systemId;
    const resources = await request.db(async (tx) => {
      try {
        const snapshot = await readableSnapshot(tx);
        return await tx.holding.findMany({
          where: { snapshotId: snapshot.id, systemId, resourceKind: { not: 'targetAccount' } },
          select: { resourceKind: true, resourceId: true, resourceName: true },
          distinct: ['resourceKind', 'resourceId'],
          orderBy: [{ resourceKind: 'asc' }, { resourceId: 'asc' }],
          take: 500,
        });
      } catch (cause) {
        if (cause instanceof SnapshotNotReadableError) return [];
        throw cause;
      }
    });
    return {
      options: resources
        .map((r) => ({ id: r.resourceId, label: `${r.resourceName} (${r.resourceKind})` }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    };
  });

  app.post('/reports/run', async (request) => {
    const body = reportRequest.parse(request.body ?? {});
    assertTokenAllows(request, reportPermissions(body.report, 'read'));
    try {
      return await runReportFor(request.tenantId, {
        report: body.report,
        params: body.params,
        userId: request.session.userId,
        sourceIp: request.ip,
      });
    } catch (cause) {
      throw problemFor(cause);
    }
  });

  /**
   * "Download CSV": a `report` export, generated by the export job under the
   * requester's authority, sealed, expiring and downloadable only by them.
   */
  app.post('/reports/download', async (request, reply) => {
    const body = reportRequest.parse(request.body ?? {});
    const params = { report: body.report, params: body.params };
    assertTokenAllows(request, exportPermissions('report', params));
    const scheduler = schedulerOr503(options.scheduler);
    try {
      const created = await requestExport(scheduler, request.tenantId, {
        kind: 'report',
        params,
        ttlHours: 24,
        requestedByUserId: request.session.userId,
        requestedViaToken: request.session.viaToken,
        sourceIp: request.ip,
      });
      return reply.status(202).send({ export: created });
    } catch (cause) {
      if (cause instanceof JobNotQueuedError) {
        throw new ProblemError(503, 'job-not-queued', 'Export not queued', `${cause.message}. Try again when the job queue is back.`);
      }
      throw problemFor(cause);
    }
  });

  /**
   * A stored result, as a scheduled delivery's link opens it. Only the
   * recipient's own export; their access is checked again now, and the open
   * is audited. The file itself comes from `GET /exports/:id/download`, which
   * checks everything once more.
   */
  app.get('/reports/results/:id', async (request) => {
    const { id } = idParam.parse(request.params);
    const userId = request.session.userId;
    const found = await request.db((tx) => readExport(tx, id, { userId, all: false }));
    if (found === null || found.kind !== 'report') throw new ProblemError(404, 'not-found', 'Result not found');
    const parsed = reportExportParams(found.params);
    if (parsed === null) throw new ProblemError(404, 'not-found', 'Result not found');
    const { allowed, scheduleName } = await request.db(async (tx) => {
      const authority = await reportAuthority(tx, userId, parsed.report, 'copy');
      const schedule =
        found.reportScheduleId === null
          ? null
          : await tx.reportSchedule.findUnique({ where: { id: found.reportScheduleId }, select: { name: true } });
      await recordEvent(tx, {
        actorUserId: userId,
        action: 'report.open',
        targetType: 'DataExport',
        targetId: id,
        outcome: authority.allowed ? 'success' : 'failure',
        sourceIp: request.ip,
        payload: { report: parsed.report, ...(authority.allowed ? {} : { reason: 'forbidden' }) },
      });
      return { allowed: authority.allowed, scheduleName: schedule?.name ?? null };
    });
    return {
      export: found,
      report: parsed.report,
      params: parsed.params,
      scheduleName,
      allowed,
    };
  });

  app.get('/reports/schedules', async (request) => ({
    schedules: await request.db((tx) => listReportSchedules(tx, request.session.userId)),
  }));

  const saveSchedule = async (request: FastifyRequest, scheduleId: string | null) => {
    const body = reportScheduleBody.parse(request.body ?? {});
    assertTokenAllows(request, reportPermissions(body.report as ReportId, 'copy'));
    try {
      return await saveReportSchedule(request.tenantId, {
        scheduleId,
        body,
        actorUserId: request.session.userId,
        sourceIp: request.ip,
      });
    } catch (cause) {
      throw problemFor(cause);
    }
  };

  app.post('/reports/schedules', async (request, reply) => {
    const id = await saveSchedule(request, null);
    return reply.status(201).send({ id });
  });

  app.put('/reports/schedules/:id', async (request) => {
    const { id } = idParam.parse(request.params);
    await saveSchedule(request, id);
    return { id };
  });

  app.delete('/reports/schedules/:id', async (request, reply) => {
    const { id } = idParam.parse(request.params);
    const existing = await request.db((tx) =>
      tx.reportSchedule.findUnique({ where: { id }, select: { report: true } }),
    );
    if (existing === null) throw new ProblemError(404, 'not-found', 'Schedule not found');
    if (isReportId(existing.report)) assertTokenAllows(request, reportPermissions(existing.report, 'copy'));
    try {
      await deleteReportSchedule(request.tenantId, {
        scheduleId: id,
        actorUserId: request.session.userId,
        sourceIp: request.ip,
      });
    } catch (cause) {
      throw problemFor(cause);
    }
    return reply.status(204).send();
  });

  /** The time zone schedules run in: a tenant setting, so `tenant.manage`. */
  app.put('/reports/settings', async (request) => {
    const body = reportSettingsBody.parse(request.body ?? {});
    const allowed = await request.db((tx) =>
      hasPermission(tx, request.session.userId, PERMISSIONS.TENANT_MANAGE),
    );
    if (!allowed || !tokenScopeAllows(request, PERMISSIONS.TENANT_MANAGE)) {
      throw new ProblemError(403, 'forbidden', 'Forbidden', `Requires ${PERMISSIONS.TENANT_MANAGE}`);
    }
    try {
      const timeZone = await setTenantTimeZone(request.tenantId, {
        timeZone: body.timeZone,
        actorUserId: request.session.userId,
        sourceIp: request.ip,
      });
      return { timeZone };
    } catch (cause) {
      throw problemFor(cause);
    }
  });
}
