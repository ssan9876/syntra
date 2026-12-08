import { assignmentRequest, bulkLifecycleRequest, caseNoteRequest, caseReopenRequest, caseResolutionRequest, decisionRequest, idParams, legalHoldQuery, legalHoldRequest, listQuery, moverApplyRequest, moverPreviewRequest, observationRequest, onboardingRequest, plannedSimulationRequest, simulationRequest, stepOutcomeParams, stepOutcomeRequest, stepOutcomeResponse } from './lifecycle-operations.js';
import { lifecyclePolicyUpdateSchema } from '@syntra/core';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getLifecycleOperationsMetricsResponse,
  getLifecycleOperationsResponse,
  getLifecyclePolicyResponse,
  patchLifecyclePolicyResponse,
  getLifecycleOperationsByIdResponse,
  getLifecycleOperationsByIdNotificationsResponse,
  postLifecycleOperationsByIdAcknowledgeResponse,
  postLifecycleOperationsByIdRetryResponse,
  postLifecycleOperationsByIdCaseNotesResponse,
  postLifecycleOperationsByIdResolveResponse,
  getLifecycleLegalHoldsResponse,
  postLifecycleLegalHoldsResponse,
  postLifecycleLegalHoldsByIdReleaseResponse,
  postLifecycleOperationsByIdApproveResponse,
  postLifecycleOperationsByIdRejectResponse,
  postLifecycleOperationsByIdCancelResponse,
  postLifecycleOperationsBulkResponse,
  postLifecycleOperationsByIdObservationsResponse,
  patchLifecycleOperationsByIdAssignmentResponse,
  postPersonsByIdMoverPreviewResponse,
  postPersonsByIdMoverApplyResponse,
  postLifecycleOperationsSimulateResponse,
  postLifecycleSimulationsResponse,
  getLifecycleSimulationsResponse,
  getLifecycleSimulationsByIdResponse,
  postLifecycleOperationsOnboardResponse,
  postLifecycleOperationsByIdReopenResponse,
  postLifecycleOperationsByIdRetryAfterVerificationResponse,
} from './lifecycle-operations.responses.js';

/**
 * The OpenAPI description of the routes in `lifecycle-operations.ts`.
 *
 * A lifecycle operation is the durable record of one joiner, mover or leaver
 * change and the case built around it. Several of these routes are the
 * approval and verification gates of that record, so their refusals are
 * spelled out: `409 approval-required`, `409 verification-required`,
 * `403 approval-four-eyes` (the requester may not approve their own work).
 */
export const lifecycleOperationsOpenApi = describeAdminRoutes('Lifecycle operations', {
  'GET /lifecycle-operations/metrics': { response: getLifecycleOperationsMetricsResponse, summary: 'Read lifecycle operation counts and SLO health' },
  'GET /lifecycle-operations': {
    response: getLifecycleOperationsResponse,
    summary: 'List lifecycle operations',
    query: listQuery,
  },
  'GET /lifecycle-policy': { response: getLifecyclePolicyResponse, summary: "Read the tenant's lifecycle policy" },
  'PATCH /lifecycle-policy': {
    response: patchLifecyclePolicyResponse,
    summary: "Update the tenant's lifecycle policy",
    description: 'Approval thresholds, SLOs, escalation owner and idempotency retention. Send only the fields to change.',
    body: lifecyclePolicyUpdateSchema,
  },
  'GET /lifecycle-operations/:id': {
    response: getLifecycleOperationsByIdResponse,
    summary: 'Read a lifecycle operation with its steps and case history',
    params: idParams,
  },
  'GET /lifecycle-operations/:id/notifications': {
    response: getLifecycleOperationsByIdNotificationsResponse,
    summary: 'List the notifications sent for a lifecycle operation',
    params: idParams,
  },
  'POST /lifecycle-operations/:id/acknowledge': {
    response: postLifecycleOperationsByIdAcknowledgeResponse,
    summary: 'Acknowledge a lifecycle operation',
    params: idParams,
  },
  'POST /lifecycle-operations/:id/retry': {
    response: postLifecycleOperationsByIdRetryResponse,
    summary: 'Retry the failed steps of a lifecycle operation',
    description:
      'For a target write whose outcome was ambiguous, record an observation first and use `retry-after-verification` instead.',
    params: idParams,
  },
  'POST /lifecycle-operations/:id/case-notes': {
    response: postLifecycleOperationsByIdCaseNotesResponse,
    summary: 'Add a note to a lifecycle case',
    body: caseNoteRequest,
    params: idParams,
    status: 201,
  },
  'POST /lifecycle-operations/:id/resolve': {
    response: postLifecycleOperationsByIdResolveResponse,
    summary: 'Resolve a lifecycle case with a resolution code',
    body: caseResolutionRequest,
    params: idParams,
  },
  'POST /lifecycle-operations/:id/reopen': {
    summary: 'Reopen a resolved lifecycle case',
    body: caseReopenRequest,
    params: idParams,
    response: postLifecycleOperationsByIdReopenResponse,
  },
  'GET /lifecycle-legal-holds': {
    response: getLifecycleLegalHoldsResponse,
    summary: 'List legal holds on lifecycle records',
    description: 'Active holds by default; `active=false` lists released ones. `subjectId` needs `subjectType`.',
    query: legalHoldQuery,
  },
  'POST /lifecycle-legal-holds': {
    response: postLifecycleLegalHoldsResponse,
    summary: 'Place a legal hold on a lifecycle operation or simulation',
    description: 'A held record and its linked evidence are exempt from retention deletion until the hold is released.',
    body: legalHoldRequest,
    status: 201,
  },
  'POST /lifecycle-legal-holds/:id/release': {
    response: postLifecycleLegalHoldsByIdReleaseResponse,
    summary: 'Release a legal hold',
    params: idParams,
  },
  'POST /lifecycle-operations/:id/retry-after-verification': {
    summary: 'Retry a lifecycle operation once an unknown outcome has been verified',
    description: 'Refused with `409 verification-required` unless the latest recorded observation is complete and shows the target does not match what was expected.',
    params: idParams,
    response: postLifecycleOperationsByIdRetryAfterVerificationResponse,
  },
  'POST /lifecycle-operations/:id/approve': {
    response: postLifecycleOperationsByIdApproveResponse,
    summary: 'Approve a lifecycle operation awaiting approval',
    description: 'Four-eyes: the person who requested the operation cannot approve it (`403 approval-four-eyes`).',
    params: idParams,
  },
  'POST /lifecycle-operations/:id/reject': {
    response: postLifecycleOperationsByIdRejectResponse,
    summary: 'Reject a lifecycle operation awaiting approval',
    body: decisionRequest,
    params: idParams,
  },
  'POST /lifecycle-operations/:id/cancel': {
    response: postLifecycleOperationsByIdCancelResponse,
    summary: 'Cancel a lifecycle operation',
    body: decisionRequest,
    params: idParams,
  },
  'POST /lifecycle-operations/bulk': {
    response: postLifecycleOperationsBulkResponse,
    summary: 'Acknowledge or retry up to 100 lifecycle operations',
    description:
      'Answers with a result per operation; one refusal does not hide the others. When policy requires approval for a bulk retry, nothing is retried: the answer is `202` with `approvalRequired: true` and the id of a new `bulk_retry` operation that a second person approves. The same caller submitting the same set within the same UTC minute gets that same operation back.',
    body: bulkLifecycleRequest,
  },
  'POST /lifecycle-operations/:id/observations': {
    response: postLifecycleOperationsByIdObservationsResponse,
    summary: 'Record the observed target state for a lifecycle step',
    description: 'How an unknown or unverified target outcome is settled, including by an operator confirming it by hand.',
    body: observationRequest,
    params: idParams,
  },
  'POST /lifecycle-operations/:id/steps/:stepId/outcome': {
    summary: 'Complete or fail a lifecycle step that waits for a person',
    description:
      'For a ticket system closing the ticket a `lifecycle-step-manual` webhook opened. `completed` sets the step to `manual`, as **Confirm by hand** does in the console; `failed` fails it. Send `attempt` from the webhook: an outcome for an earlier attempt is refused with `409 step-outcome-conflict`, and `attempt` in the answer is the current one. IDEMPOTENT: repeating the outcome the step already has answers `200` with `changed: false` and writes no audit event. The other outcome, or a step that is not waiting for a person, is refused with `409 step-outcome-conflict`.',
    body: stepOutcomeRequest,
    params: stepOutcomeParams,
    response: stepOutcomeResponse,
  },
  'PATCH /lifecycle-operations/:id/assignment': {
    response: patchLifecycleOperationsByIdAssignmentResponse,
    summary: 'Assign an owner, priority and due date to a lifecycle case',
    body: assignmentRequest,
    params: idParams,
  },
  'POST /persons/:id/mover/preview': {
    response: postPersonsByIdMoverPreviewResponse,
    summary: "Preview a change to a person's contract and its access consequences",
    description: 'Changes nothing. The answer carries the `revision` the apply request must echo.',
    body: moverPreviewRequest,
    params: idParams,
  },
  'POST /persons/:id/mover/apply': {
    response: postPersonsByIdMoverApplyResponse,
    summary: 'Apply a previewed mover change',
    description:
      'Send the preview back. The server recomputes the plan from persisted state and refuses with `409 stale-preview` if the person changed since; presentation fields in the preview are ignored.',
    body: moverApplyRequest,
    params: idParams,
  },
  'POST /lifecycle-operations/simulate': {
    response: postLifecycleOperationsSimulateResponse,
    summary: 'Simulate the target actions for a hypothetical account state',
    description: 'Pure computation; nothing is stored or written.',
    body: simulationRequest,
  },
  'POST /lifecycle-simulations': {
    response: postLifecycleSimulationsResponse,
    summary: 'Run and store a joiner, mover or leaver simulation for a person or department',
    description: 'Name exactly one of `personId` or `department`. No target is written.',
    body: plannedSimulationRequest,
    status: 201,
  },
  'GET /lifecycle-simulations': { response: getLifecycleSimulationsResponse, summary: 'List stored lifecycle simulations' },
  'GET /lifecycle-simulations/:id': {
    response: getLifecycleSimulationsByIdResponse,
    summary: 'Read a stored lifecycle simulation',
    params: idParams,
  },
  'POST /lifecycle-operations/onboard': {
    response: postLifecycleOperationsOnboardResponse,
    summary: 'Onboard a person: create the person, contract, optional login and target work',
    description:
      'IDEMPOTENT on `idempotencyKey`: the first request answers `201`; a repeat with the same key and the same input answers `200` with what the first one created. A key is released only when lifecycle retention deletes its operation. When a login is created and the tenant setting `welcomeEmailEnabled` is on, the `201` carries `welcome`: whether the person was emailed a password-setup link at their personal email, and if not, why.',
    body: onboardingRequest,
    status: 201,
  },
});
