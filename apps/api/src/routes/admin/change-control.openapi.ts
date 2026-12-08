import { changeControlPolicyBody, changeDecisionBody, changeRequestParams } from './change-control.js';
import {
  changeRequestListQuery,
  changeRequestListResponse,
  changeRequestStatusResponse,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getChangeControlResponse,
  putChangeControlPolicyResponse,
  postChangeControlRequestsByIdApproveResponse,
  postChangeControlRequestsByIdWithdrawResponse,
  postChangeControlRequestsByIdRejectResponse,
} from './change-control.responses.js';

/**
 * The OpenAPI description of the routes in `change-control.ts`. The
 * `/change-control` routes are published session-only: a token is refused at
 * every one (`TOKEN_DENIED_ROUTES`), and approval needs a recently stepped-up
 * session a token can never be. `GET /change-requests/:id` is open to tokens.
 */
export const changeControlOpenApi = describeAdminRoutes('Change control', {
  'GET /change-requests': {
    summary: 'List the held changes you requested',
    description:
      'The calling account\'s own held changes, newest first, at most 100, with the same fields as `GET /change-requests/{id}`. Never another account\'s. A pending request past `expiresAt` reads as `expired`.',
    query: changeRequestListQuery,
    response: changeRequestListResponse,
  },
  'GET /change-requests/:id': {
    summary: 'Read a held change you requested',
    description:
      'What the `202` of a held write links to (`links.self`, `Location`). Only the account that requested the change may read it; any other id answers `404`. A pending request past `expiresAt` reads as `expired`. Once `status` is `applied`, `objectId` is the id of the object the change created or changed. Poll it; `GET /change-requests` lists your own.',
    params: changeRequestParams,
    response: changeRequestStatusResponse,
    readOnly: Object.keys(changeRequestStatusResponse.shape),
  },
  'GET /change-control': {
    response: getChangeControlResponse,
    summary: 'Get the privileged change policy and the queue of held changes',
    description: 'Lists which privileged change classes the tenant holds for a second administrator, the class catalogue, and recent change requests (pending ones past their 72-hour window are closed as expired first).',
  },
  'PUT /change-control/policy': {
    response: putChangeControlPolicyResponse,
    summary: 'Set which privileged change classes are held for a second administrator',
    description: 'Turning a class on applies at once. Turning one off is itself held: the response is `202` with the change request, and needs a reason in the `X-Syntra-Change-Reason` header (URI-encoded) — without one the answer is `409 change-approval-required`.',
    body: changeControlPolicyBody,
    heldForApproval: true,
  },
  'POST /change-control/requests/:id/approve': {
    response: postChangeControlRequestsByIdApproveResponse,
    summary: 'Approve and apply a held privileged change',
    description: 'Four-eyes: never the requester, and only an administrator holding the permission the change class needs, from a console session stepped up in the last ten minutes. Refused as `stale` (and the request invalidated) if the object it changes was modified after the request. The change is applied in the same transaction; for a token or a new webhook endpoint the response carries its secret, returned once.',
    params: changeRequestParams,
    body: changeDecisionBody,
  },
  'POST /change-control/requests/:id/reject': {
    summary: 'Reject a held privileged change',
    description: 'Never the requester, who may withdraw instead.',
    params: changeRequestParams,
    body: changeDecisionBody,
    response: postChangeControlRequestsByIdRejectResponse,
  },
  'POST /change-control/requests/:id/withdraw': {
    response: postChangeControlRequestsByIdWithdrawResponse,
    summary: 'Withdraw your own held privileged change',
    params: changeRequestParams,
  },
});
