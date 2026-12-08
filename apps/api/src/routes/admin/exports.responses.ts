import { z } from 'zod';

/**
 * What the routes in `exports.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /exports`. */
export const getExportsResponse = z.object({
  exports: z.array(z.object({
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
  })),
});

/** `POST /exports/:id/revoke`. */
export const postExportsByIdRevokeResponse = z.object({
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
    revokedByUserId: uuid.nullable(),
    purgedAt: timestamp.nullable(),
    downloadCount: z.number().int(),
    lastDownloadedAt: timestamp.nullable(),
    reportScheduleId: z.string().nullable(),
    truncated: z.boolean(),
  }),
});

/** `POST /exports`. */
export const postExportsResponse = z.object({
  export: z.object({
    id: z.string(),
    kind: z.string(),
    status: z.string(),
    params: z.unknown(),
    format: z.string(),
    requestedByUserId: z.string(),
    requestedViaToken: z.boolean(),
    requestedAt: timestamp,
    ttlHours: z.number(),
    startedAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    rowCount: z.number().nullable(),
    byteLength: z.number().nullable(),
    sha256: z.string().nullable(),
    filename: z.string().nullable(),
    error: z.string().nullable(),
    revokedAt: timestamp.nullable(),
    revokedByUserId: z.string().nullable(),
    purgedAt: timestamp.nullable(),
    downloadCount: z.number(),
    lastDownloadedAt: timestamp.nullable(),
    reportScheduleId: z.string().nullable(),
    truncated: z.boolean(),
  }),
});

/** `GET /exports/:id`. */
export const getExportsByIdResponse = z.object({
  export: z.object({
    id: z.string(),
    kind: z.string(),
    status: z.string(),
    params: z.unknown(),
    format: z.string(),
    requestedByUserId: z.string(),
    requestedViaToken: z.boolean(),
    requestedAt: timestamp,
    ttlHours: z.number(),
    startedAt: timestamp.nullable(),
    completedAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    rowCount: z.number().nullable(),
    byteLength: z.number().nullable(),
    sha256: z.string().nullable(),
    filename: z.string().nullable(),
    error: z.string().nullable(),
    revokedAt: timestamp.nullable(),
    revokedByUserId: z.string().nullable(),
    purgedAt: timestamp.nullable(),
    downloadCount: z.number(),
    lastDownloadedAt: timestamp.nullable(),
    reportScheduleId: z.string().nullable(),
    truncated: z.boolean(),
  }),
});
