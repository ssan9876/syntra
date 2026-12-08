import { approvalDelegationBody, audiencePreviewBody, createdIdResponse, decideRequestBody, delegatedTaskRequest, idParam, productBody, productResponse, resolutionPreviewBody, resourceDelegationBody, resourceOwnerBody, revokeGrantBody, settingsBody, sweepApplyBody, workflowBody } from '@syntra/contracts';
import { requestListQuery } from './automate.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getAutomateTasksActionsResponse,
  getAutomateTasksResponse,
  postAutomateTasksResponse,
  putAutomateTasksByIdResponse,
  getAutomateTasksByIdRunsResponse,
  getAutomateProductsResponse,
  postAutomateProductsAudiencePreviewResponse,
  getAutomateWorkflowsResponse,
  postAutomateWorkflowsResponse,
  postAutomateWorkflowsResolutionPreviewResponse,
  getAutomateRequestsResponse,
  postAutomateRequestsByIdDecideResponse,
  getAutomateSweepsResponse,
  postAutomateSweepsResponse,
  postAutomateSweepsByIdApplyResponse,
  getAutomateSettingsResponse,
  postAutomateApprovalDelegationsResponse,
  postAutomateGrantExpiryReleaseResponse,
  getAutomateRequestsByIdResponse,
  postAutomateResourceDelegationsResponse,
  getAutomateSweepsByIdResponse,
} from './automate.responses.js';

/**
 * The OpenAPI description of the routes in `automate.ts`: delegated tasks,
 * the requestable-access catalog (products and approval workflows), access
 * requests and their decisions, and expiry sweeps.
 */
export const automateOpenApi = describeAdminRoutes('Automate', {
  'GET /automate/tasks/actions': {
    response: getAutomateTasksActionsResponse,
    summary: 'List the actions a delegated task may perform',
  },
  'GET /automate/tasks': { response: getAutomateTasksResponse, summary: 'List delegated tasks' },
  'POST /automate/tasks': {
    response: postAutomateTasksResponse,
    summary: 'Create a delegated task',
    description: 'Refused with `400 unknown-action` or `400 form-missing-input` when the form does not supply what the action needs.',
    body: delegatedTaskRequest,
    status: 201,
  },
  'PUT /automate/tasks/:id': {
    response: putAutomateTasksByIdResponse,
    summary: 'Replace a delegated task',
    body: delegatedTaskRequest,
    params: idParam,
  },
  'DELETE /automate/tasks/:id': { summary: 'Delete a delegated task', params: idParam, status: 204 },
  'GET /automate/tasks/:id/runs': { response: getAutomateTasksByIdRunsResponse, summary: 'List the runs of a delegated task', params: idParam },
  'GET /automate/products': { response: getAutomateProductsResponse, summary: 'List requestable access products' },
  'GET /automate/products/:id': {
    summary: 'Read a requestable access product',
    description: 'With its grants. Each update replaces the grants, so a grant `id` changes when the product is updated.',
    params: idParam,
    response: productResponse,
    readOnly: ['id', 'tenantId', 'createdAt', 'updatedAt', 'grants[].id', 'grants[].tenantId', 'grants[].productId'],
  },
  'POST /automate/products/audience-preview': {
    response: postAutomateProductsAudiencePreviewResponse,
    summary: 'Preview who a product audience would include',
    description: 'Changes nothing.',
    body: audiencePreviewBody,
  },
  'POST /automate/products': {
    summary: 'Create a requestable access product',
    description: 'A `slug` another product that is not retired already has is refused with `409 slug-taken`. A retired product holds no slug.',
    body: productBody,
    response: createdIdResponse,
    readOnly: ['id'],
    status: 201,
  },
  'PUT /automate/products/:id': {
    summary: 'Replace a requestable access product',
    description: '`status: retired` takes it out of the catalog and frees its slug. Bringing it back while another product has the slug is refused with `409 slug-taken`.',
    body: productBody,
    params: idParam,
    status: 204,
  },
  'GET /automate/workflows': { response: getAutomateWorkflowsResponse, summary: 'List approval workflows' },
  'POST /automate/workflows': { response: postAutomateWorkflowsResponse, summary: 'Create an approval workflow', body: workflowBody, status: 201 },
  'PUT /automate/workflows/:id': {
    summary: 'Replace an approval workflow',
    body: workflowBody,
    params: idParam,
    status: 204,
  },
  'POST /automate/workflows/resolution-preview': {
    response: postAutomateWorkflowsResolutionPreviewResponse,
    summary: 'Preview who would approve a request under a workflow',
    description: 'Changes nothing.',
    body: resolutionPreviewBody,
  },
  'GET /automate/requests': { response: getAutomateRequestsResponse, summary: 'List access requests', query: requestListQuery },
  'GET /automate/requests/:id': {
    summary: 'Read an access request with its decisions and notifications',
    params: idParam,
    response: getAutomateRequestsByIdResponse,
  },
  'POST /automate/requests/:id/decide': {
    response: postAutomateRequestsByIdDecideResponse,
    summary: 'Approve or reject an access request',
    description:
      'A requester cannot decide their own request (`403 self-approval`); a request that is no longer pending answers `409`.',
    body: decideRequestBody,
    params: idParam,
  },
  'GET /automate/sweeps': { response: getAutomateSweepsResponse, summary: 'List the 50 most recent access-expiry sweeps' },
  'GET /automate/sweeps/:id': {
    summary: 'Read an access-expiry sweep with its actions and exceptions',
    params: idParam,
    response: getAutomateSweepsByIdResponse,
  },
  'POST /automate/sweeps': {
    response: postAutomateSweepsResponse,
    summary: 'Preview an access-expiry sweep',
    description: 'Records which grants would lapse because every contract of their holder ended, and flags grants whose holder left the product audience; nothing is removed until the sweep is applied. Grants past their end date are ended by the five-minute background pass, not by the sweep.',
    status: 201,
  },
  'POST /automate/sweeps/:id/apply': {
    response: postAutomateSweepsByIdApplyResponse,
    summary: 'Apply a previewed access-expiry sweep',
    description: 'Ends the grants the preview found, or only the ones named in `only`. A grant ended since the preview is skipped. A sweep the mass-change guard blocked is applied only with `confirm: true`, and only when the guard allows confirmation at all.',
    body: sweepApplyBody,
    params: idParam,
  },
  'POST /automate/grant-expiry/release': {
    summary: 'End grants held by the grant expiry hold',
    description: 'The next background pass, within 5 minutes, ends every grant past its end now, without the hold check. Returns how many were held.',
    response: postAutomateGrantExpiryReleaseResponse,
  },
  'GET /automate/settings': { response: getAutomateSettingsResponse, summary: 'Read Automate settings' },
  'PUT /automate/settings': { summary: 'Replace Automate settings', body: settingsBody, status: 204 },
  'PUT /automate/resource-owners': {
    summary: 'Set the owner of a resource',
    body: resourceOwnerBody,
    status: 204,
  },
  'POST /automate/resource-delegations': {
    summary: "Delegate a resource owner's responsibilities",
    body: resourceDelegationBody,
    status: 201,
    response: postAutomateResourceDelegationsResponse,
  },
  'POST /automate/approval-delegations': {
    summary: "Delegate a person's approvals to someone else",
    body: approvalDelegationBody,
    status: 201,
    response: postAutomateApprovalDelegationsResponse,
  },
  'DELETE /automate/approval-delegations/:id': {
    summary: 'Remove an approval delegation',
    params: idParam,
    status: 204,
  },
  'POST /automate/grants/:id/revoke': {
    summary: 'Revoke an access grant',
    body: revokeGrantBody,
    params: idParam,
    status: 204,
  },
});
