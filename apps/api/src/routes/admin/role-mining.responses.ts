import { z } from 'zod';

/**
 * What the routes in `role-mining.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /govern/role-mining`. */
export const getGovernRoleMiningResponse = z.object({
  settings: z.object({
    id: uuid,
    tenantId: uuid,
    minGroupSize: z.number().int(),
    minConfidencePercent: z.number(),
    minSupport: z.number().int(),
    includePairs: z.boolean(),
    runAfterSnapshot: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  latestRun: z.object({
    id: uuid,
    tenantId: uuid,
    snapshotId: uuid.nullable(),
    snapshotAsOf: timestamp.nullable(),
    trigger: z.string(),
    status: z.string(),
    requestedByUserId: z.string().nullable(),
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
    finishedAt: timestamp.nullable(),
    thresholds: z.unknown(),
    populationCount: z.number().int(),
    suggestionCount: z.number().int(),
    suppressedCount: z.number().int(),
    error: z.string().nullable(),
  }).nullable(),
  run: z.object({
    id: uuid,
    tenantId: uuid,
    snapshotId: uuid.nullable(),
    snapshotAsOf: timestamp.nullable(),
    trigger: z.string(),
    status: z.string(),
    requestedByUserId: z.string().nullable(),
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
    finishedAt: timestamp.nullable(),
    thresholds: z.unknown(),
    populationCount: z.number().int(),
    suggestionCount: z.number().int(),
    suppressedCount: z.number().int(),
    error: z.string().nullable(),
  }).nullable(),
  suggestions: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    runId: uuid,
    rank: z.number().int(),
    kind: z.string(),
    systemId: uuid,
    systemName: z.string(),
    conditionKey: z.string(),
    condition: z.unknown(),
    matchCount: z.number().int(),
    resources: z.array(z.object({
      resourceKind: z.string(),
      resourceId: z.string(),
      resourceName: z.string(),
      key: z.string(),
      holders: z.number(),
      via: z.object({
        request: z.number(),
        source: z.number(),
        rule: z.number(),
        direct: z.number(),
        unexplained: z.number(),
      }),
      unknown: z.number(),
      lacking: z.number(),
      confidence: z.number(),
      privileged: z.boolean(),
    })),
    gainCount: z.number().int(),
    confidence: z.number(),
    sodConflicts: z.unknown(),
    privileged: z.boolean(),
    blockedReason: z.string().nullable(),
  })),
});

/** `PUT /govern/role-mining/settings`. */
export const putGovernRoleMiningSettingsResponse = z.object({
  settings: z.object({
    id: uuid,
    tenantId: uuid,
    minGroupSize: z.number().int(),
    minConfidencePercent: z.number(),
    minSupport: z.number().int(),
    includePairs: z.boolean(),
    runAfterSnapshot: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
});

/** `POST /govern/role-mining/runs`. */
export const postGovernRoleMiningRunsResponse = z.object({
  run: z.object({
    id: uuid,
    tenantId: uuid,
    snapshotId: z.string().nullable(),
    snapshotAsOf: timestamp.nullable(),
    trigger: z.string(),
    status: z.string(),
    requestedByUserId: uuid.nullable(),
    createdAt: timestamp,
    startedAt: timestamp.nullable(),
    finishedAt: timestamp.nullable(),
    thresholds: z.unknown(),
    populationCount: z.number().int(),
    suggestionCount: z.number().int(),
    suppressedCount: z.number().int(),
    error: z.string().nullable(),
  }),
});

/** `POST /govern/role-mining/suggestions/:id/open`. */
export const postGovernRoleMiningSuggestionsByIdOpenResponse = z.object({
  prefill: z.object({
    kind: z.enum(['businessRule', 'groupRule', 'appAssignment']),
    targetSystemId: uuid.optional(),
    name: z.string().optional(),
    condition: z.unknown().optional(),
    entitlementIds: z.array(z.string()).optional(),
    grantsAccount: z.boolean().optional(),
    groupId: z.string().optional(),
    applicationId: z.string().optional(),
    orgUnitId: z.string().optional(),
    orgUnitName: z.string().optional(),
  }),
});

/** `POST /govern/role-mining/suggestions/:id/dismiss`. */
export const postGovernRoleMiningSuggestionsByIdDismissResponse = z.object({
  dismissed: z.number().int(),
});

/** `GET /govern/role-mining/dismissals`. */
export const getGovernRoleMiningDismissalsResponse = z.object({
  dismissals: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    key: z.string(),
    kind: z.string(),
    systemId: uuid,
    conditionKey: z.string(),
    condition: z.unknown(),
    resourceKind: z.string(),
    resourceId: z.string(),
    resourceName: z.string(),
    reason: z.string(),
    dismissedByUserId: uuid.nullable(),
    dismissedAt: timestamp,
  })),
});

/** `GET /govern/role-mining/suggestions/:id/people`. */
export const getGovernRoleMiningSuggestionsByIdPeopleResponse = z.object({
  total: z.number(),
  people: z.array(z.object({
    personId: z.string(),
    displayName: z.string(),
    holds: z.record(z.string(), z.enum(['request', 'unknown', 'source', 'rule', 'direct', 'unexplained']).nullable()),
  })),
});
