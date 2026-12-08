/**
 * Operations that answer with JSON and publish no response schema yet, by
 * `METHOD url`. They are published as "a JSON object".
 *
 * None of them is called successfully by an API test, so nothing could check
 * a schema written for them (`conformance.ts`). To describe one: add a test
 * that reads its answer, add `response` to its description, and delete it
 * here. `openapi.test.ts` fails on a route that is here and described, and
 * on an undescribed route that is not here — a new route ships with its
 * response described.
 */
export const RESPONSE_UNDESCRIBED: readonly string[] = [
  'POST /api/admin/applications/:id/claims/apply-set',
  'GET /api/admin/applications/:id/ldap',
  'DELETE /api/admin/audit/views/:id',
  'POST /api/admin/automate/approval-delegations',
  'POST /api/admin/automate/grant-expiry/release',
  'GET /api/admin/automate/requests/:id',
  'POST /api/admin/automate/resource-delegations',
  'GET /api/admin/automate/sweeps/:id',
  'POST /api/admin/backups/:name/download',
  'POST /api/admin/backups/offsite/test',
  'POST /api/admin/break-glass/accounts/:userId/rotate',
  'POST /api/admin/change-control/requests/:id/reject',
  'GET /api/admin/credentials/rotations/:id',
  'POST /api/admin/credentials/rotations/:id/rollback',
  'POST /api/admin/exports',
  'GET /api/admin/exports/:id',
  'GET /api/admin/exports/:id/download',
  'GET /api/admin/govern/campaigns/:id',
  'POST /api/admin/govern/campaigns/:id/rebase',
  'GET /api/admin/govern/evidence/:id',
  'GET /api/admin/govern/role-mining/suggestions/:id/people',
  'POST /api/admin/govern/snapshots',
  'GET /api/admin/govern/snapshots/:id',
  'GET /api/admin/govern/snapshots/:id/coverage',
  'POST /api/admin/govern/sod/rules',
  'POST /api/admin/govern/sod/violations/:id/except',
  'POST /api/admin/govern/sources/:kind/:id/refresh',
  'POST /api/admin/lifecycle-operations/:id/reopen',
  'POST /api/admin/lifecycle-operations/:id/retry-after-verification',
  'POST /api/admin/org-units/:id/containers',
  'POST /api/admin/org-units/:id/deactivate',
  'POST /api/admin/org-units/:id/reactivate',
  'POST /api/admin/person-duplicate-reviews/:id/resolve',
  'DELETE /api/admin/person-source-links/:id',
  'POST /api/admin/persons/:id/provision-receipts/:receiptId/retry',
  'POST /api/admin/persons/:id/reactivate',
  'POST /api/admin/privacy/cases/:id/erasure/cancel',
  'POST /api/admin/privacy/cases/:id/restriction/lift',
  'POST /api/admin/targets/:id/accounts/:personId/adopt',
  'GET /api/admin/targets/:id/accounts/:personId/adoption-candidate',
  'POST /api/admin/targets/:id/adapter/deprecation-override',
  'POST /api/admin/targets/:id/adapter/deprecation-override/clear',
  'POST /api/admin/targets/:id/adapter/rollback',
  'GET /api/admin/targets/:id/conflicts/adoption-preview',
  'POST /api/admin/targets/:id/entitlements/refresh',
  'PUT /api/admin/targets/:id/placements/:personId',
  'POST /api/admin/targets/:id/runs/:runId/apply',
  'POST /api/admin/targets/test',
  'POST /api/admin/tenant/deletion/requests/:id/cancel',
  'POST /api/admin/update/rollback',
  'POST /api/admin/users/:id/reactivate',
  'POST /api/admin/users/:id/unlock',
  'POST /api/admin/webhooks/:id/deliveries/:deliveryId/retry',
];
