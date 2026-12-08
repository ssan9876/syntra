import { createHash } from 'node:crypto';
import { withTenant, type TenantClient } from '@syntra/db';
import { REPORT_IDS, REPORT_PARAMS, type ReportId } from '@syntra/contracts';
import { recordEvent } from '../audit/audit-service.js';
import { csvCell } from '../govern/export-service.js';
import { SnapshotNotReadableError } from '../govern/readable.js';
import { governReadScope, holdsGovernPermission, type GovernScope } from '../govern/scope.js';
import { PERMISSIONS, type Permission } from '../rbac/permissions.js';
import { hasPermission } from '../rbac/rbac-service.js';
import {
  REPORTS,
  REPORT_ROW_LIMIT,
  type ReportColumn,
  type ReportFamily,
  type ReportRow,
} from './definitions.js';

/**
 * Who may read a report, and the run itself.
 *
 * READING needs the permission that already guards the data: `govern.read`
 * (and its org-unit scope) for the Govern reports, `audit.read` for the
 * sign-in report. TAKING A COPY -- a CSV download or a scheduled delivery,
 * both of which are a `report` export -- needs what the export service asks
 * of the same data: `govern.export` as well for a Govern report, as a
 * `govern_access` export does.
 */

export class ReportRefusedError extends Error {
  constructor(
    readonly code: 'forbidden' | 'no_snapshot' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'ReportRefusedError';
  }
}

export function isReportId(value: string): value is ReportId {
  return (REPORT_IDS as readonly string[]).includes(value);
}

export function reportFamily(report: ReportId): ReportFamily {
  return REPORTS[report].family;
}

/** The permissions a report needs, for a read or for a copy. A machine token must hold every one. */
export function reportPermissions(report: ReportId, purpose: 'read' | 'copy'): Permission[] {
  if (reportFamily(report) === 'audit') return [PERMISSIONS.AUDIT_READ];
  return purpose === 'read'
    ? [PERMISSIONS.GOVERN_READ]
    : [PERMISSIONS.GOVERN_READ, PERMISSIONS.GOVERN_EXPORT];
}

export interface ReportAuthority {
  allowed: boolean;
  /** `tenant`, or `org-units:` and a digest of the units: what a result may contain. */
  fingerprint: string | null;
  scope: GovernScope;
}

function scopeFingerprint(scope: GovernScope): string {
  if (scope.kind !== 'orgUnits') return scope.kind;
  const ids = [...scope.orgUnitIds].sort().join(',');
  return `org-units:${createHash('sha256').update(ids).digest('hex').slice(0, 32)}`;
}

const DENIED: ReportAuthority = { allowed: false, fingerprint: null, scope: { kind: 'none' } };

/**
 * Whether `userId` may read (or take a copy of) `report` now, and under what
 * scope. The Govern reports ask the Govern questions (`governReadScope`,
 * `holdsGovernPermission`) for the reason `govern/scope.ts` records: a
 * department lead whose one scoped role carries `govern.read` reads their
 * department.
 */
export async function reportAuthority(
  tx: TenantClient,
  userId: string,
  report: ReportId,
  purpose: 'read' | 'copy',
): Promise<ReportAuthority> {
  if (reportFamily(report) === 'audit') {
    const allowed = await hasPermission(tx, userId, PERMISSIONS.AUDIT_READ);
    return allowed ? { allowed, fingerprint: 'tenant', scope: { kind: 'tenant' } } : DENIED;
  }
  const scope = await governReadScope(tx, userId);
  if (scope.kind === 'none') return DENIED;
  if (purpose === 'copy' && !(await holdsGovernPermission(tx, userId, PERMISSIONS.GOVERN_EXPORT))) {
    return DENIED;
  }
  return { allowed: true, fingerprint: scopeFingerprint(scope), scope };
}

export interface ReportResult {
  report: ReportId;
  columns: ReportColumn[];
  rows: ReportRow[];
  truncated: boolean;
  rowLimit: number;
  asOf: string;
  snapshotId: string | null;
  withheldForScope: number;
}

/**
 * Runs a report under a scope already decided by `reportAuthority`. Records
 * nothing; the callers audit, because they know who asked and why.
 */
export async function executeReport(
  tenantId: string,
  report: ReportId,
  params: Record<string, unknown>,
  scope: GovernScope,
  options: { limit?: number; now?: Date } = {},
): Promise<ReportResult> {
  const parsed = REPORT_PARAMS[report].safeParse(params);
  if (!parsed.success) throw new ReportRefusedError('invalid', 'Report parameters are not valid.');
  const limit = Math.max(1, Math.min(options.limit ?? REPORT_ROW_LIMIT, REPORT_ROW_LIMIT));
  const definition = REPORTS[report];
  try {
    const output = await definition.run({
      tenantId,
      params: parsed.data as Record<string, unknown>,
      scope,
      limit,
      now: options.now ?? new Date(),
    });
    return {
      report,
      columns: definition.columns,
      rows: output.rows,
      truncated: output.truncated,
      rowLimit: limit,
      asOf: output.asOf.toISOString(),
      snapshotId: output.snapshotId,
      withheldForScope: output.withheldForScope,
    };
  } catch (cause) {
    if (cause instanceof SnapshotNotReadableError) {
      throw new ReportRefusedError('no_snapshot', 'No complete access snapshot yet. Build one under Governance.');
    }
    throw cause;
  }
}

/**
 * "Run now": checks the reader's authority, runs the report under their
 * scope, and records that they read it. A refusal is recorded too.
 */
export async function runReportFor(
  tenantId: string,
  input: {
    report: ReportId;
    params: Record<string, unknown>;
    userId: string;
    sourceIp: string | null;
    now?: Date;
  },
): Promise<ReportResult> {
  const authority = await withTenant(tenantId, (tx) => reportAuthority(tx, input.userId, input.report, 'read'));
  if (!authority.allowed) {
    await withTenant(tenantId, (tx) =>
      recordEvent(tx, {
        actorUserId: input.userId,
        action: 'report.run',
        targetType: 'Report',
        targetId: null,
        outcome: 'failure',
        sourceIp: input.sourceIp,
        payload: { report: input.report, params: input.params, reason: 'forbidden' },
      }),
    );
    throw new ReportRefusedError(
      'forbidden',
      `Report needs ${reportPermissions(input.report, 'read').join(' and ')}.`,
    );
  }
  const result = await executeReport(tenantId, input.report, input.params, authority.scope, {
    ...(input.now ? { now: input.now } : {}),
  });
  await withTenant(tenantId, (tx) =>
    recordEvent(tx, {
      actorUserId: input.userId,
      action: 'report.run',
      targetType: 'Report',
      targetId: null,
      outcome: 'success',
      sourceIp: input.sourceIp,
      payload: {
        report: input.report,
        params: input.params,
        rowCount: result.rows.length,
        truncated: result.truncated,
        withheldForScope: result.withheldForScope,
        authority: authority.fingerprint,
        snapshotId: result.snapshotId,
      },
    }),
  );
  return result;
}

/**
 * A report result as CSV: the export watermark as leading columns on every
 * row (export id, requester, tenant, time), then the report's own columns.
 * Every cell goes through `csvCell`, which neutralises a value a spreadsheet
 * would read as a formula (`=`, `+`, `-`, `@`, tab, carriage return).
 *
 * `truncated` is a column on every row, for the reason the watermark is: a
 * CSV is sorted and pasted elsewhere, and a note on the first line would not
 * survive that.
 */
export function reportCsv(result: ReportResult, watermark: Readonly<Record<string, string>> = {}): string {
  const leading: Record<string, string> = {
    ...watermark,
    report: result.report,
    as_of: result.asOf,
    truncated: result.truncated ? `true: first ${result.rowLimit} rows only` : 'false',
  };
  const columns = [...Object.keys(leading), ...result.columns.map((c) => c.key)];
  const text = (value: unknown): string =>
    value === null || value === undefined ? '' : typeof value === 'string' ? value : String(value);
  const lines = [columns.map(csvCell).join(',')];
  for (const row of result.rows) {
    lines.push(columns.map((c) => csvCell(c in leading ? leading[c]! : text(row[c]))).join(','));
  }
  // An empty result still says so, as the Govern CSV does: a header and
  // nothing else is indistinguishable from a file that failed half-way.
  if (result.rows.length === 0) {
    lines.push(columns.map((c) => csvCell(c in leading ? leading[c]! : c === columns.at(-1) ? 'no rows' : '')).join(','));
  }
  return `${lines.join('\n')}\n`;
}
