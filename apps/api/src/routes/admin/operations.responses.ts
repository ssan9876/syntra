import { z } from 'zod';

/**
 * What the routes in `operations.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /job-health`. */
export const getJobHealthResponse = z.object({
  generatedAt: timestamp,
  queueReadable: z.boolean(),
  thresholds: z.object({
    orphanGraceMs: z.number(),
    queueDelaySlaMs: z.number(),
    stuckAfterMs: z.number(),
    heartbeatStaleMs: z.number(),
    poisonAttempts: z.number().int(),
    poisonWindowMs: z.number(),
  }),
  counts: z.object({
    orphaned: z.number().int(),
    stuck: z.number().int(),
    duplicated: z.number().int(),
    delayed: z.number().int(),
    poisoned: z.number().int(),
    saturation_deferred: z.number(),
  }),
  findings: z.array(z.object({
    id: z.string(),
    finding: z.string(),
    kind: z.string(),
    subjectId: uuid,
    subjectType: z.string(),
    status: z.string(),
    since: timestamp,
    ageSeconds: z.number(),
    detail: z.string(),
    error: z.unknown().nullable(),
    subjectLabel: z.string(),
    errorClass: z.unknown().nullable(),
    inFlightActions: z.unknown().nullable(),
    repairs: z.array(z.string()),
  })),
});

/** `POST /job-health/repair`. */
export const postJobHealthRepairResponse = z.object({
  repair: z.object({
    outcome: z.string(),
    findings: z.array(z.string()),
    previousStatus: z.string().nullable(),
    status: z.string().nullable(),
    detail: z.string(),
    kind: z.string(),
    subjectId: uuid,
    action: z.string(),
  }),
});

/** `GET /status`. */
export const getStatusResponse = z.object({
  generatedAt: timestamp,
  overall: z.string(),
  components: z.array(z.object({
    name: z.string(),
    state: z.string(),
    detail: z.string(),
  })),
  degradation: z.object({
    writeStop: z.object({
      active: z.boolean(),
      since: z.unknown().nullable(),
      expiresAt: z.unknown().nullable(),
    }),
    targetWriteStops: z.array(z.unknown()),
    staleReadiness: z.array(z.object({
      targetId: uuid,
      name: z.string(),
      reason: z.string(),
      checkedAt: z.unknown().nullable(),
    })),
    connectorOutages: z.array(z.unknown()),
    jobs: z.object({
      orphaned: z.number().int(),
      stuck: z.number().int(),
      duplicated: z.number().int(),
      delayed: z.number().int(),
      poisoned: z.number().int(),
      saturation_deferred: z.number(),
    }),
    queueReadable: z.boolean(),
  }),
});

/** `GET /deployment/status`. */
export const getDeploymentStatusResponse = z.object({
  generatedAt: timestamp,
  overall: z.string(),
  release: z.object({
    version: z.string(),
    commit: z.unknown().nullable(),
    released: z.unknown().nullable(),
  }),
  components: z.array(z.object({
    name: z.string(),
    state: z.string(),
    detail: z.string(),
  })),
  probes: z.array(z.object({
    name: z.string(),
    status: z.string(),
    detail: z.string(),
  })),
  migrations: z.object({
    applied: z.number().int(),
    pending: z.number().int(),
    failed: z.number().int(),
    newerThanBuild: z.number().int(),
  }),
  queue: z.object({
    readable: z.boolean(),
    pending: z.unknown().nullable(),
    missingSchedules: z.number().int(),
  }),
  tenants: z.object({
    active: z.number().int(),
    withWriteStop: z.number().int(),
    withJobTrouble: z.number().int(),
  }),
  jobs: z.array(z.unknown()),
});
