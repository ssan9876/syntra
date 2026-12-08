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
    finding: z.enum(['orphaned', 'stuck', 'duplicated', 'delayed', 'poisoned', 'saturation_deferred']),
    kind: z.enum(['lifecycle_operation', 'sync_run', 'person_import_run', 'provision_run', 'person_provision_receipt', 'data_export', 'scheduled_job']),
    subjectId: uuid,
    subjectType: z.string(),
    status: z.string().nullable(),
    since: timestamp,
    ageSeconds: z.number(),
    detail: z.string(),
    error: z.string().nullable(),
    subjectLabel: z.string().nullable(),
    errorClass: z.enum(['timeout', 'unknown', 'cancelled', 'database', 'conflict', 'not_found', 'write_stop', 'abandoned', 'guard', 'queue', 'throttled', 'unauthorized', 'forbidden', 'validation', 'network', 'crypto']).nullable(),
    inFlightActions: z.number().nullable(),
    repairs: z.array(z.enum(['requeue', 'mark_failed', 'release_lease'])),
  })),
});

/** `POST /job-health/repair`. */
export const postJobHealthRepairResponse = z.object({
  repair: z.object({
    outcome: z.enum(['repaired', 'noop']),
    findings: z.array(z.enum(['orphaned', 'stuck', 'duplicated', 'delayed', 'poisoned', 'saturation_deferred'])),
    previousStatus: z.string().nullable(),
    status: z.string().nullable(),
    detail: z.string(),
    kind: z.enum(['lifecycle_operation', 'sync_run', 'person_import_run', 'provision_run', 'person_provision_receipt', 'data_export', 'scheduled_job']),
    subjectId: uuid,
    action: z.enum(['requeue', 'mark_failed', 'release_lease']),
  }),
});

/** `GET /status`. */
export const getStatusResponse = z.object({
  generatedAt: timestamp,
  overall: z.enum(['operational', 'degraded', 'unavailable']),
  components: z.array(z.object({
    name: z.enum(['database', 'smtp', 'queue', 'api', 'key_provider']),
    state: z.enum(['unknown', 'operational', 'degraded', 'unavailable']),
    detail: z.string(),
  })),
  degradation: z.object({
    writeStop: z.object({
      active: z.boolean(),
      since: z.string().nullable(),
      expiresAt: z.string().nullable(),
    }),
    targetWriteStops: z.array(z.object({
      targetId: z.string(),
      name: z.string(),
      since: z.string().nullable(),
      expiresAt: z.string().nullable(),
    })),
    staleReadiness: z.array(z.object({
      targetId: uuid,
      name: z.string(),
      reason: z.enum(['failing', 'never_tested', 'configuration_changed', 'older_than_7_days']),
      checkedAt: z.string().nullable(),
    })),
    connectorOutages: z.array(z.object({
      systemKind: z.enum(['target', 'directory_source', 'hr_source']),
      id: z.string(),
      name: z.string(),
      since: z.string(),
      errorClass: z.enum(['timeout', 'unknown', 'cancelled', 'database', 'conflict', 'not_found', 'write_stop', 'abandoned', 'guard', 'queue', 'throttled', 'unauthorized', 'forbidden', 'validation', 'network', 'crypto']),
      evidence: z.enum(['readiness_check', 'last_run']),
    })),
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
  overall: z.enum(['operational', 'degraded', 'unavailable']),
  release: z.object({
    version: z.string(),
    commit: z.string().nullable(),
    released: z.string().nullable(),
  }),
  components: z.array(z.object({
    name: z.enum(['database', 'smtp', 'queue', 'api', 'key_provider']),
    state: z.enum(['unknown', 'operational', 'degraded', 'unavailable']),
    detail: z.string(),
  })),
  probes: z.array(z.object({
    name: z.string(),
    status: z.enum(['skip', 'pass', 'fail']),
    detail: z.string(),
  })),
  migrations: z.object({
    applied: z.number().int(),
    pending: z.number().int(),
    failed: z.number().int(),
    newerThanBuild: z.number().int(),
  }).nullable(),
  queue: z.object({
    readable: z.boolean(),
    pending: z.number().nullable(),
    missingSchedules: z.number().int().nullable(),
  }),
  tenants: z.object({
    active: z.number().int(),
    withWriteStop: z.number().int(),
    withJobTrouble: z.number().int(),
  }),
  jobs: z.array(z.object({
    kind: z.enum(['lifecycle_operation', 'sync_run', 'person_import_run', 'provision_run', 'person_provision_receipt', 'data_export', 'scheduled_job']),
    finding: z.enum(['orphaned', 'stuck', 'duplicated', 'delayed', 'poisoned', 'saturation_deferred']),
    count: z.number(),
  })),
});
