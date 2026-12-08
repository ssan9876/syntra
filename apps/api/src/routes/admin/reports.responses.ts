import { z } from 'zod';

/**
 * What the routes in `reports.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /reports`. */
export const getReportsResponse = z.object({
  reports: z.array(z.object({
    id: z.enum(['access_holders', 'leavers_with_accounts', 'orphan_accounts', 'review_completion', 'privileged_holders', 'sign_in_failures']),
    family: z.enum(['govern', 'audit']),
    source: z.enum(['snapshot', 'live']),
    columns: z.array(z.object({
      key: z.string(),
      type: z.enum(['number', 'boolean', 'datetime', 'text']),
    })),
    readable: z.boolean(),
    copyable: z.boolean(),
  })),
  timeZone: z.string(),
  rowLimit: z.number().int(),
  scheduleLimit: z.number().int(),
  manageTimeZone: z.boolean(),
});

/** `GET /reports/options`. */
export const getReportsOptionsResponse = z.object({
  options: z.array(z.object({
    id: z.string(),
    label: z.string(),
  })),
});

/** `POST /reports/run`. */
export const postReportsRunResponse = z.object({
  report: z.enum(['access_holders', 'leavers_with_accounts', 'orphan_accounts', 'review_completion', 'privileged_holders', 'sign_in_failures']),
  columns: z.array(z.object({
    key: z.string(),
    type: z.enum(['number', 'boolean', 'datetime', 'text']),
  })),
  rows: z.array(z.object({
    occurred_at: timestamp,
    event: z.string(),
    account: z.string(),
    source_ip: z.string(),
    reason: z.string(),
    locked_until: z.unknown(),
  })),
  truncated: z.boolean(),
  rowLimit: z.number().int(),
  asOf: timestamp,
  snapshotId: z.unknown(),
  withheldForScope: z.number().int(),
});

/** `POST /reports/download`. */
export const postReportsDownloadResponse = z.object({
  export: z.object({
    id: uuid,
    kind: z.string(),
    status: z.string(),
    params: z.unknown(),
    format: z.string(),
    requestedByUserId: uuid,
    requestedViaToken: z.boolean(),
    requestedAt: timestamp,
    ttlHours: z.number().int(),
    startedAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    rowCount: z.number().int().nullable(),
    byteLength: z.number().int().nullable(),
    sha256: z.string().nullable(),
    filename: z.string().nullable(),
    error: z.string().nullable(),
    revokedAt: timestamp.nullable(),
    revokedByUserId: z.string().nullable(),
    purgedAt: timestamp.nullable(),
    downloadCount: z.number().int(),
    lastDownloadedAt: timestamp.nullable(),
    reportScheduleId: z.string().nullable(),
    truncated: z.boolean(),
  }),
});

/** `GET /reports/results/:id`. */
export const getReportsResultsByIdResponse = z.object({
  export: z.object({
    id: uuid,
    kind: z.string(),
    status: z.string(),
    params: z.unknown(),
    format: z.string(),
    requestedByUserId: uuid,
    requestedViaToken: z.boolean(),
    requestedAt: timestamp,
    ttlHours: z.number().int(),
    startedAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    rowCount: z.number().int().nullable(),
    byteLength: z.number().int().nullable(),
    sha256: z.string().nullable(),
    filename: z.string().nullable(),
    error: z.string().nullable(),
    revokedAt: timestamp.nullable(),
    revokedByUserId: z.string().nullable(),
    purgedAt: timestamp.nullable(),
    downloadCount: z.number().int(),
    lastDownloadedAt: timestamp.nullable(),
    reportScheduleId: z.string().nullable(),
    truncated: z.boolean(),
  }),
  report: z.enum(['access_holders', 'leavers_with_accounts', 'orphan_accounts', 'review_completion', 'privileged_holders', 'sign_in_failures']),
  params: z.record(z.string(), z.unknown()),
  scheduleName: z.unknown(),
  allowed: z.boolean(),
});

/** `GET /reports/schedules`. */
export const getReportsSchedulesResponse = z.object({
  schedules: z.array(z.object({
    id: uuid,
    name: z.string(),
    report: z.string(),
    params: z.unknown(),
    cadence: z.string(),
    time: z.string(),
    weekday: z.number().int().nullable(),
    monthDay: z.number().int().nullable(),
    enabled: z.boolean(),
    owner: z.object({
      userId: uuid,
      login: z.string().nullable(),
      displayName: z.string().nullable(),
    }),
    nextRunAt: timestamp,
    lastRunAt: timestamp.nullable(),
    lastRunStatus: z.string().nullable(),
    lastRunError: z.string().nullable(),
    suspendedAt: timestamp.nullable(),
    suspendedReason: z.string().nullable(),
    recipients: z.array(z.object({
      userId: uuid,
      login: z.string().nullable(),
      displayName: z.string().nullable(),
      stoppedAt: timestamp.nullable(),
      stoppedReason: z.string().nullable(),
    })),
    updatedAt: timestamp,
  })),
});

/** `POST /reports/schedules`. */
export const postReportsSchedulesResponse = z.object({
  id: uuid,
});

/** `PUT /reports/schedules/:id`. */
export const putReportsSchedulesByIdResponse = z.object({
  id: uuid,
});

/** `PUT /reports/settings`. */
export const putReportsSettingsResponse = z.object({
  timeZone: z.string(),
});
