import { z } from 'zod';

/**
 * What the routes in `employee-lifecycle.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /persons/:id/offboarding`. */
export const getPersonsByIdOffboardingResponse = z.object({
  person: z.object({
    id: uuid,
    givenName: z.string(),
    familyName: z.string(),
    status: z.string(),
    departureOverride: timestamp.nullable(),
    updatedAt: timestamp,
  }),
  accounts: z.array(z.object({
    id: uuid,
    login: z.string(),
    status: z.string(),
    updatedAt: timestamp,
    source: z.object({
      name: z.string(),
      writebackEnabled: z.boolean(),
      writebackDisable: z.boolean(),
    }).nullable(),
  })),
  targets: z.array(z.object({
    id: z.string(),
    status: z.string(),
    target: z.object({
      name: z.string(),
      id: z.string(),
      enabled: z.boolean(),
      schedule: z.string().nullable(),
      autoApply: z.boolean(),
      entitlementRevocationDelayDays: z.number(),
      disableGraceDays: z.number(),
      archiveAfterDays: z.number().nullable(),
      deleteAfterDays: z.number().nullable(),
    }),
    correlationKey: z.string(),
    disableDueAt: timestamp.nullable(),
    archiveDueAt: timestamp.nullable(),
    lastReconciledAt: timestamp.nullable(),
  })),
  revision: z.string(),
  latestAttempt: z.object({
    occurredAt: timestamp,
    action: z.string(),
    payload: z.unknown(),
  }).nullable(),
});

/** `GET /employee-work`. */
export const getEmployeeWorkResponse = z.object({
  items: z.array(z.object({
    id: z.string(),
    kind: z.string(),
    lifecycleKind: z.string().nullable().optional(),
    personId: uuid.nullable(),
    personName: z.string(),
    status: z.string(),
    priority: z.string().nullable().optional(),
    overdue: z.boolean().nullable().optional(),
    overdueReason: z.string().nullable().optional(),
    approvalRequired: z.boolean().optional(),
    summary: z.string(),
    updatedAt: timestamp,
    targetName: z.string().nullable().optional(),
    ownerName: z.string().nullable().optional(),
    lane: z.enum(['action', 'waiting', 'blocked', 'overdue']).optional(),
  })),
  counts: z.object({
    onboarding: z.number().int(),
    offboarding: z.number().int(),
    failed: z.number().int(),
    total: z.number().int(),
  }),
  lanes: z.object({
    action: z.number().int(),
    waiting: z.number().int(),
    blocked: z.number().int(),
    overdue: z.number().int(),
  }).optional(),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

/** `POST /persons/:id/offboarding`. */
export const postPersonsByIdOffboardingResponse = z.object({
  attemptId: uuid,
  operationId: uuid,
  results: z.array(z.object({
    userId: uuid,
    login: z.string(),
    status: z.string(),
    message: z.string(),
  })),
  targetWorkPending: z.boolean(),
  provisionMessage: z.string().nullable(),
  priority: z.string(),
  sloDeadlineAt: timestamp.nullable(),
  approvalRequired: z.boolean(),
  approvalReason: z.string().nullable(),
});
