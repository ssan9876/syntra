import { z } from 'zod';

/**
 * What the routes in `sync-runs.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /sync-runs`. */
export const getSyncRunsResponse = z.object({
  runs: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    sourceId: uuid,
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    recordsRead: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    error: z.string().nullable(),
    unresolvedMembers: z.number().int(),
    mappingFailures: z.number().int(),
    mappingFailureReasons: z.array(z.string()),
    cancelState: z.string().nullable(),
    cancelRequestedAt: timestamp.nullable(),
    cancelRequestedByUserId: z.string().nullable(),
    cancelResolvedAt: timestamp.nullable(),
  })),
});

/** `GET /sync-runs/:id`. */
export const getSyncRunsByIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  sourceId: uuid,
  status: z.string(),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
  recordsRead: z.number().int(),
  requiresConfirmation: z.boolean(),
  blockedReason: z.string().nullable(),
  error: z.string().nullable(),
  unresolvedMembers: z.number().int(),
  mappingFailures: z.number().int(),
  mappingFailureReasons: z.array(z.string()),
  cancelState: z.string().nullable(),
  cancelRequestedAt: timestamp.nullable(),
  cancelRequestedByUserId: uuid.nullable(),
  cancelResolvedAt: timestamp.nullable(),
  changes: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    runId: uuid,
    changeType: z.string(),
    targetType: z.string(),
    targetId: z.string().nullable(),
    sourceAnchor: z.string().nullable(),
    before: z.unknown(),
    after: z.unknown(),
    status: z.string(),
    message: z.string().nullable(),
  })),
  changeTotal: z.number().int(),
  proposedTotal: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

/** `POST /sync-runs/:id/apply`. */
export const postSyncRunsByIdApplyResponse = z.object({
  id: uuid,
  tenantId: uuid,
  sourceId: uuid,
  status: z.string(),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
  recordsRead: z.number().int(),
  requiresConfirmation: z.boolean(),
  blockedReason: z.string().nullable(),
  error: z.string().nullable(),
  unresolvedMembers: z.number().int(),
  mappingFailures: z.number().int(),
  mappingFailureReasons: z.array(z.string()),
  cancelState: z.string().nullable(),
  cancelRequestedAt: timestamp.nullable(),
  cancelRequestedByUserId: z.string().nullable(),
  cancelResolvedAt: timestamp.nullable(),
});

/** `POST /sync-runs/:id/cancel`. */
export const postSyncRunsByIdCancelResponse = z.object({
  outcome: z.enum(['cancelled', 'requested', 'already_requested']),
  previousStatus: z.string(),
  run: z.object({
    id: uuid,
    tenantId: uuid,
    sourceId: uuid,
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    recordsRead: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    error: z.string().nullable(),
    unresolvedMembers: z.number().int(),
    mappingFailures: z.number().int(),
    mappingFailureReasons: z.array(z.string()),
    cancelState: z.string().nullable(),
    cancelRequestedAt: timestamp.nullable(),
    cancelRequestedByUserId: uuid.nullable(),
    cancelResolvedAt: timestamp.nullable(),
  }),
});
