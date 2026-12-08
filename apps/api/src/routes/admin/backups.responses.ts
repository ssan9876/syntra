import { z } from 'zod';

/**
 * What the routes in `backups.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** One job of the backup agent, as `backup-agent/agent.ts` declares it. */
const backupJob = z.object({
  id: uuid,
  kind: z.enum(['backup', 'restore', 'verify']),
  state: z.enum(['running', 'succeeded', 'failed']),
  step: z.string(),
  /** The outcome, once finished. */
  message: z.string().nullable(),
  backupName: z.string().nullable(),
  requestedBy: uuid.nullable(),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
});

/** The last backup, verification or off-site copy (`BackupEvent` in core). */
const backupEvent = z.object({
  at: timestamp,
  ok: z.boolean(),
  name: z.string().nullable(),
  message: z.string().nullable(),
});

/** `GET /backups`. */
export const getBackupsResponse = z.object({
  configured: z.boolean(),
  status: z.object({
    version: z.string(),
    startedAt: timestamp,
    health: z.object({
      lastBackup: backupEvent.nullable(),
      lastBackupSuccessAt: timestamp.nullable(),
      lastVerify: backupEvent.nullable(),
      lastVerifySuccessAt: timestamp.nullable(),
      lastCopy: backupEvent.nullable(),
      lastCopySuccessAt: timestamp.nullable(),
    }),
    verifyEveryDays: z.number().int(),
    offsite: z.object({
      bucket: z.string(),
      endpoint: z.string().nullable(),
      prefix: z.string(),
    }).nullable(),
    intervalHours: z.number().int(),
    intervalSetAt: timestamp.nullable(),
    retention: z.object({
      hourly: z.number().int(),
      daily: z.number().int(),
      weekly: z.number().int(),
      manual: z.number().int(),
    }),
    fingerprint: z.string().nullable(),
    copyConfigured: z.boolean(),
    current: backupJob.nullable(),
    recent: z.array(backupJob),
    lastScheduledAt: timestamp.nullable(),
  }).nullable(),
  backups: z.array(z.object({
    name: z.string(),
    createdAt: timestamp,
    version: z.string(),
    database: z.string().optional(),
    tableDataSections: z.number().int(),
    bytes: z.number().int(),
    masterKeyFingerprint: z.string().nullable(),
    kind: z.enum(['manual', 'scheduled', 'uploaded', 'pre-restore']),
    key: z.enum(['match', 'unknown', 'mismatch']),
    versionCheck: z.enum(['unknown', 'ok', 'newer']),
    verifiedAt: timestamp.optional(),
    verifiedTables: z.number().int().optional(),
    verifiedRows: z.number().int().optional(),
  })),
  version: z.string(),
});

/** `PUT /backups/schedule`. */
export const putBackupsScheduleResponse = z.object({
  intervalHours: z.number().int(),
});

/** `POST /backups`. */
export const postBackupsResponse = z.object({
  job: backupJob,
});

/** `GET /backups/jobs/:id`. */
export const getBackupsJobsByIdResponse = z.object({
  job: backupJob,
});

/** `POST /backups/:name/verify`. */
export const postBackupsByNameVerifyResponse = z.object({
  job: backupJob,
});

/** `POST /backups/upload`. */
export const postBackupsUploadResponse = z.object({
  backup: z.object({
    name: z.string(),
    createdAt: timestamp,
    version: z.string(),
    database: z.string().optional(),
    tableDataSections: z.number().int(),
    bytes: z.number().int(),
    masterKeyFingerprint: z.string().nullable(),
    kind: z.enum(['manual', 'scheduled', 'uploaded', 'pre-restore']),
    key: z.enum(['match', 'unknown', 'mismatch']),
    versionCheck: z.enum(['unknown', 'ok', 'newer']),
    verifiedAt: z.string().optional(),
    verifiedTables: z.number().optional(),
    verifiedRows: z.number().optional(),
  }),
});

/** `POST /backups/:name/restore`. */
export const postBackupsByNameRestoreResponse = z.object({
  job: backupJob,
});

/** `POST /backups/offsite/test`. */
export const postBackupsOffsiteTestResponse = z.object({
  ok: z.boolean(),
});
