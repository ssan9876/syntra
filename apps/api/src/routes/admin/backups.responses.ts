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

/** `GET /backups`. */
export const getBackupsResponse = z.object({
  configured: z.boolean(),
  status: z.object({
    version: z.string(),
    startedAt: timestamp,
    health: z.object({
      lastBackup: z.object({
        at: timestamp,
        ok: z.boolean(),
        name: z.string(),
        message: z.unknown().nullable(),
      }).nullable(),
      lastBackupSuccessAt: timestamp.nullable(),
      lastVerify: z.object({
        at: timestamp,
        ok: z.boolean(),
        name: z.string(),
        message: z.unknown().nullable(),
      }).nullable(),
      lastVerifySuccessAt: timestamp.nullable(),
      lastCopy: z.object({
        at: timestamp,
        ok: z.boolean(),
        name: z.string(),
        message: z.string(),
      }).nullable(),
      lastCopySuccessAt: z.unknown().nullable(),
    }),
    verifyEveryDays: z.number().int(),
    offsite: z.object({
      bucket: z.string(),
      endpoint: z.unknown().nullable(),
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
    fingerprint: z.unknown().nullable(),
    copyConfigured: z.boolean(),
    current: z.unknown().nullable(),
    recent: z.array(z.object({
      id: uuid,
      kind: z.string(),
      state: z.string(),
      step: z.string(),
      message: z.string(),
      backupName: z.string(),
      requestedBy: uuid,
      startedAt: timestamp,
      finishedAt: timestamp,
    })),
    lastScheduledAt: z.unknown().nullable(),
  }).nullable(),
  backups: z.array(z.object({
    name: z.string(),
    createdAt: timestamp,
    version: z.string(),
    database: z.string(),
    tableDataSections: z.number().int(),
    bytes: z.number().int(),
    masterKeyFingerprint: z.unknown().nullable(),
    kind: z.string(),
    key: z.string(),
    versionCheck: z.string(),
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
  job: z.object({
    id: uuid,
    kind: z.string(),
    state: z.string(),
    step: z.string(),
    message: z.unknown().nullable(),
    backupName: z.unknown().nullable(),
    requestedBy: uuid,
    startedAt: timestamp,
    finishedAt: z.unknown().nullable(),
  }),
});

/** `GET /backups/jobs/:id`. */
export const getBackupsJobsByIdResponse = z.object({
  job: z.object({
    id: uuid,
    kind: z.string(),
    state: z.string(),
    step: z.string(),
    message: z.string(),
    backupName: z.string(),
    requestedBy: uuid,
    startedAt: timestamp,
    finishedAt: timestamp,
  }),
});

/** `POST /backups/:name/verify`. */
export const postBackupsByNameVerifyResponse = z.object({
  job: z.object({
    id: uuid,
    kind: z.string(),
    state: z.string(),
    step: z.string(),
    message: z.unknown().nullable(),
    backupName: z.string(),
    requestedBy: uuid,
    startedAt: timestamp,
    finishedAt: z.unknown().nullable(),
  }),
});

/** `POST /backups/upload`. */
export const postBackupsUploadResponse = z.object({
  backup: z.object({
    name: z.string(),
    createdAt: timestamp,
    version: z.string(),
    database: z.string(),
    tableDataSections: z.number().int(),
    bytes: z.number().int(),
    masterKeyFingerprint: z.unknown().nullable(),
    kind: z.string(),
    key: z.string(),
    versionCheck: z.string(),
  }),
});

/** `POST /backups/:name/restore`. */
export const postBackupsByNameRestoreResponse = z.object({
  job: z.object({
    id: uuid,
    kind: z.string(),
    state: z.string(),
    step: z.string(),
    message: z.unknown().nullable(),
    backupName: z.string(),
    requestedBy: uuid,
    startedAt: timestamp,
    finishedAt: z.unknown().nullable(),
  }),
});
