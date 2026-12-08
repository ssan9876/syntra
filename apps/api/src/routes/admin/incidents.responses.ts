import { z } from 'zod';

/**
 * What the routes in `incidents.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /incidents`. */
export const getIncidentsResponse = z.object({
  incidents: z.array(z.object({
    kind: z.enum(['scheduler_unavailable', 'mail_to_test_server', 'database_default_password', 'public_url_not_https', 'webhook_undelivered', 'notification_undelivered', 'target_runs_skipped', 'target_never_completed', 'target_runs_partially_applied', 'provision_run_failed', 'sync_run_failed', 'task_failing', 'credential_expired', 'backups_failing', 'siem_export_failing', 'grant_expiry_held', 'expiry_removal_waiting', 'report_delivery_stopped']),
    severity: z.enum(['warning', 'critical']),
    title: z.string(),
    detail: z.string(),
    count: z.number().int(),
    lastAt: timestamp.nullable(),
    href: z.string(),
    items: z.array(z.object({
      label: z.string(),
      detail: z.string().nullable(),
      at: timestamp.nullable(),
      href: z.string().nullable(),
    })),
    resolvable: z.boolean(),
    acknowledged: z.object({
      at: timestamp,
      by: z.string().nullable(),
      note: z.string().nullable(),
    }).nullable(),
  })),
});

/** `GET /attention/summary`. */
export const getAttentionSummaryResponse = z.object({
  total: z.number().int(),
  provisionRuns: z.object({
    count: z.number().int(),
    items: z.array(z.object({
      runId: uuid,
      targetSystemId: uuid,
      targetName: z.string(),
      status: z.enum(['blocked', 'previewed']),
      requiresConfirmation: z.boolean(),
      blockedReason: z.string().nullable(),
      plannedChanges: z.number().int(),
      planned: z.string().nullable(),
      summary: z.string(),
      startedAt: timestamp,
      href: z.string(),
    })),
  }).nullable(),
  heldActions: z.object({
    count: z.number().int(),
    items: z.array(z.object({
      finishedAt: z.string().nullable(),
      targetSystemId: z.string(),
      targetName: z.string(),
      runId: z.string(),
      count: z.number(),
      actionTypes: z.array(z.string()),
      href: z.string(),
    })),
  }).nullable(),
  lifecycle: z.object({
    failed: z.number().int(),
    awaitingVerification: z.number().int(),
    items: z.array(z.object({
      operationId: uuid,
      kind: z.string(),
      state: z.enum(['failed', 'awaiting_verification']),
      message: z.string().nullable(),
      updatedAt: timestamp,
      href: z.string(),
    })),
  }).nullable(),
  changeRequests: z.object({
    count: z.number().int(),
    items: z.array(z.object({
      id: uuid,
      summary: z.string(),
      changeClass: z.string(),
      requestedAt: timestamp,
      expiresAt: timestamp,
      href: z.string(),
    })),
  }).nullable(),
});
