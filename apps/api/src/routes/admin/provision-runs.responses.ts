import { z } from 'zod';

/**
 * What the routes in `provision-runs.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `POST /targets/:id/runs`. */
export const postTargetsByIdRunsResponse = z.object({
  jobId: z.string().nullable(),
});

/** `GET /targets/:id/runs`. */
export const getTargetsByIdRunsResponse = z.object({
  runs: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    targetSystemId: uuid,
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    lastProgressAt: timestamp.nullable(),
    createAccountCount: z.number().int(),
    updateAccountCount: z.number().int(),
    enableAccountCount: z.number().int(),
    disableAccountCount: z.number().int(),
    archiveAccountCount: z.number().int(),
    deleteAccountCount: z.number().int(),
    renameAccountCount: z.number().int(),
    grantEntitlementCount: z.number().int(),
    revokeEntitlementCount: z.number().int(),
    deactivateSyntraUserCount: z.number().int(),
    reactivateSyntraUserCount: z.number().int(),
    personsEvaluated: z.number().int(),
    personsWithActiveContract: z.number().int(),
    personsUnprocessable: z.number().int(),
    accountsReadFromTarget: z.number().int(),
    entitlementsReadFromTarget: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    confirmedByUserId: z.string().nullable(),
    error: z.string().nullable(),
    cancelState: z.string().nullable(),
    cancelRequestedAt: timestamp.nullable(),
    cancelRequestedByUserId: z.string().nullable(),
    cancelResolvedAt: timestamp.nullable(),
    adapterVersion: z.string().nullable(),
    capabilityRefusedCount: z.number().int(),
    capabilityRefusal: z.string().nullable(),
    heldActions: z.number().int(),
  })),
});

/** `GET /targets/:id/runs/:runId`. */
export const getTargetsByIdRunsByRunIdResponse = z.object({
  id: uuid,
  tenantId: uuid,
  targetSystemId: uuid,
  status: z.string(),
  startedAt: timestamp,
  finishedAt: timestamp.nullable(),
  lastProgressAt: timestamp.nullable(),
  createAccountCount: z.number().int(),
  updateAccountCount: z.number().int(),
  enableAccountCount: z.number().int(),
  disableAccountCount: z.number().int(),
  archiveAccountCount: z.number().int(),
  deleteAccountCount: z.number().int(),
  renameAccountCount: z.number().int(),
  grantEntitlementCount: z.number().int(),
  revokeEntitlementCount: z.number().int(),
  deactivateSyntraUserCount: z.number().int(),
  reactivateSyntraUserCount: z.number().int(),
  personsEvaluated: z.number().int(),
  personsWithActiveContract: z.number().int(),
  personsUnprocessable: z.number().int(),
  accountsReadFromTarget: z.number().int(),
  entitlementsReadFromTarget: z.number().int(),
  requiresConfirmation: z.boolean(),
  blockedReason: z.string().nullable(),
  confirmedByUserId: z.string().nullable(),
  error: z.string().nullable(),
  cancelState: z.string().nullable(),
  cancelRequestedAt: timestamp.nullable(),
  cancelRequestedByUserId: z.string().nullable(),
  cancelResolvedAt: timestamp.nullable(),
  adapterVersion: z.string().nullable(),
  capabilityRefusedCount: z.number().int(),
  capabilityRefusal: z.string().nullable(),
  actions: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    runId: uuid,
    actionType: z.string(),
    personId: uuid.nullable(),
    accountId: uuid.nullable(),
    entitlementId: z.string().nullable(),
    before: z.unknown(),
    after: z.unknown(),
    attributedRuleIds: z.array(z.string()),
    revocationOrderId: z.string().nullable(),
    grantId: z.string().nullable(),
    sequence: z.number().int(),
    status: z.string(),
    attempts: z.number().int(),
    nextAttemptAt: timestamp.nullable(),
    message: z.string().nullable(),
    appliedAt: timestamp.nullable(),
    requiresConfirmation: z.boolean(),
    createdAt: timestamp,
    person: z.object({
      id: uuid,
      givenName: z.string(),
      familyName: z.string(),
    }).nullable(),
  })),
  exceptions: z.array(z.object({
    person: z.object({
      id: z.string(),
      givenName: z.string(),
      familyName: z.string(),
    }),
    tenantId: z.string(),
    id: z.string(),
    createdAt: timestamp,
    message: z.string(),
    kind: z.string(),
    targetSystemId: z.string(),
    personId: z.string(),
    runId: z.string(),
  })),
  heldActions: z.array(z.object({
    actionId: uuid,
    status: z.string(),
    approvable: z.boolean(),
    reason: z.string().nullable(),
    approval: z.object({
      id: uuid,
      state: z.enum(['expired', 'pending', 'consumed', 'revoked']),
      approvedByUserId: uuid,
      approvedAt: timestamp,
      expiresAt: timestamp,
      consumedAt: timestamp.nullable(),
      consumedByActionId: z.string().nullable(),
      revokedAt: timestamp.nullable(),
    }).nullable(),
  })),
});

/** `POST /targets/:id/runs/:runId/actions/:actionId/approve`. */
export const postTargetsByIdRunsByRunIdActionsByActionIdApproveResponse = z.object({
  approval: z.object({
    id: uuid,
    tenantId: uuid,
    targetSystemId: uuid,
    accountId: uuid,
    actionType: z.string(),
    fingerprint: z.string(),
    sourceActionId: uuid,
    approvedByUserId: uuid,
    approvedAt: timestamp,
    expiresAt: timestamp,
    consumedAt: timestamp.nullable(),
    consumedByActionId: z.string().nullable(),
    revokedAt: timestamp.nullable(),
    revokedByUserId: z.string().nullable(),
  }),
  jobId: z.string().nullable(),
  runRequested: z.boolean(),
});

/** `DELETE /targets/:id/runs/:runId/actions/:actionId/approve`. */
export const deleteTargetsByIdRunsByRunIdActionsByActionIdApproveResponse = z.object({
  approval: z.object({
    id: uuid,
    tenantId: uuid,
    targetSystemId: uuid,
    accountId: uuid,
    actionType: z.string(),
    fingerprint: z.string(),
    sourceActionId: uuid,
    approvedByUserId: uuid,
    approvedAt: timestamp,
    expiresAt: timestamp,
    consumedAt: timestamp.nullable(),
    consumedByActionId: z.string().nullable(),
    revokedAt: timestamp.nullable(),
    revokedByUserId: uuid.nullable(),
  }),
});

/** `POST /targets/:id/runs/:runId/cancel`. */
export const postTargetsByIdRunsByRunIdCancelResponse = z.object({
  outcome: z.enum(['cancelled', 'requested', 'already_requested']),
  previousStatus: z.string(),
  run: z.object({
    id: uuid,
    tenantId: uuid,
    targetSystemId: uuid,
    status: z.string(),
    startedAt: timestamp,
    finishedAt: timestamp.nullable(),
    lastProgressAt: timestamp.nullable(),
    createAccountCount: z.number().int(),
    updateAccountCount: z.number().int(),
    enableAccountCount: z.number().int(),
    disableAccountCount: z.number().int(),
    archiveAccountCount: z.number().int(),
    deleteAccountCount: z.number().int(),
    renameAccountCount: z.number().int(),
    grantEntitlementCount: z.number().int(),
    revokeEntitlementCount: z.number().int(),
    deactivateSyntraUserCount: z.number().int(),
    reactivateSyntraUserCount: z.number().int(),
    personsEvaluated: z.number().int(),
    personsWithActiveContract: z.number().int(),
    personsUnprocessable: z.number().int(),
    accountsReadFromTarget: z.number().int(),
    entitlementsReadFromTarget: z.number().int(),
    requiresConfirmation: z.boolean(),
    blockedReason: z.string().nullable(),
    confirmedByUserId: z.string().nullable(),
    error: z.string().nullable(),
    cancelState: z.string().nullable(),
    cancelRequestedAt: timestamp.nullable(),
    cancelRequestedByUserId: uuid.nullable(),
    cancelResolvedAt: timestamp.nullable(),
    adapterVersion: z.string().nullable(),
    capabilityRefusedCount: z.number().int(),
    capabilityRefusal: z.string().nullable(),
  }),
});

/** `GET /targets/:id/drift`. */
export const getTargetsByIdDriftResponse = z.object({
  findings: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    targetSystemId: uuid,
    runId: z.string().nullable(),
    accountId: z.string().nullable(),
    entitlementId: z.string().nullable(),
    subjectAnchor: z.string().nullable(),
    kind: z.string(),
    detail: z.unknown(),
    status: z.string(),
    fingerprint: z.string(),
    firstSeenAt: timestamp,
    lastSeenAt: timestamp,
  })),
});

/** `POST /targets/:id/runs/:runId/apply`. */
export const postTargetsByIdRunsByRunIdApplyResponse = z.object({
  status: z.string(),
  applied: z.number(),
  failed: z.number(),
  pendingRetry: z.number(),
  inFlight: z.number(),
  deferred: z.number(),
  refused: z.number(),
  skipped: z.number(),
});
