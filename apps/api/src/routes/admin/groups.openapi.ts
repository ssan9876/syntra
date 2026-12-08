import { applyGroupRuleRequest, createGroupRequest, deactivateGroupRequest, groupMembershipRuleRequest, groupResponse, groupRuleResponse, idParam, membershipParams, patchGroupRequest } from '@syntra/contracts';
import { pagingQuery, statusPageQuery } from './list-query.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getGroupsResponse,
  getGroupsByIdMembersResponse,
  postGroupsByIdRulePreviewResponse,
  postGroupsByIdRuleApplyResponse,
} from './groups.responses.js';

/** Set by the server: the source fields by Directory Sync, the status by deactivate and reactivate. */
const GROUP_READ_ONLY = [
  'id',
  'tenantId',
  'sourceId',
  'sourceAnchor',
  'status',
  'statusReason',
  'ruleEvaluatedAt',
  'ruleHeldAt',
  'ruleHeldRemoveCount',
];

/** The OpenAPI description of the routes in `groups.ts`. See openapi/describe.ts. */
export const groupsOpenApi = describeAdminRoutes('Groups', {
  'POST /groups/:id/deactivate': {
    summary: 'Deactivate a group',
    description: 'Groups are never deleted: deactivation records the reason and can be reversed with reactivate.',
    body: deactivateGroupRequest,
    params: idParam,
    response: groupResponse,
    readOnly: GROUP_READ_ONLY,
  },
  'POST /groups/:id/reactivate': {
    summary: 'Reactivate a deactivated group',
    description: 'Refused with `409 name-taken` while another active group has its name.',
    params: idParam,
    response: groupResponse,
    readOnly: GROUP_READ_ONLY,
  },
  'GET /groups': { response: getGroupsResponse, summary: 'List groups', query: statusPageQuery },
  'GET /groups/:id': { summary: 'Get a group', params: idParam, response: groupResponse, readOnly: GROUP_READ_ONLY },
  'POST /groups': {
    summary: 'Create a group',
    description: 'A `name` another active group already has is refused with `409 conflict`. A deactivated group holds no name.',
    body: createGroupRequest,
    response: groupResponse,
    readOnly: GROUP_READ_ONLY,
    status: 201,
  },
  'GET /groups/:id/members': {
    response: getGroupsByIdMembersResponse,
    summary: 'List the members of a group, a page at a time',
    description: 'By display name. `page` and `pageSize` (default 50, at most 200); `total` counts every member.',
    params: idParam,
    query: pagingQuery,
  },
  'POST /groups/:id/members/:userId': { summary: 'Add a user to a group', params: membershipParams, status: 204 },
  'DELETE /groups/:id/members/:userId': { summary: 'Remove a user from a group', params: membershipParams, status: 204 },
  'PUT /groups/:id/rule': {
    summary: 'Set or clear the membership rule',
    description: 'Applies the rule at once. Members the rule adds are removed by it when they stop matching; direct members are never removed by it.',
    body: groupMembershipRuleRequest,
    params: idParam,
    response: groupRuleResponse,
    readOnly: [...GROUP_READ_ONLY.map((field) => `group.${field}`), 'added', 'removed'],
  },
  'POST /groups/:id/rule/preview': {
    response: postGroupsByIdRulePreviewResponse,
    summary: 'Preview a membership rule',
    body: groupMembershipRuleRequest,
    params: idParam,
  },
  'POST /groups/:id/rule/apply': {
    response: postGroupsByIdRuleApplyResponse,
    summary: 'Apply the membership rule now',
    description: 'A pass that would remove more than 25% of the rule members (and more than 5) is refused with 409 rule-held unless confirm is true.',
    body: applyGroupRuleRequest,
    params: idParam,
  },
  'PATCH /groups/:id': {
    summary: 'Update a group',
    description: 'A group read from a directory source is refused with `409 source-owned`; a `name` another active group has, with `409 conflict`.',
    body: patchGroupRequest,
    params: idParam,
    response: groupResponse,
    readOnly: GROUP_READ_ONLY,
  },
});
