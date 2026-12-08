import { z } from 'zod';

/**
 * What the routes in `groups.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /groups`. */
export const getGroupsResponse = z.object({
  groups: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    description: z.string().nullable(),
    sourceId: z.string().nullable(),
    sourceAnchor: z.string().nullable(),
    status: z.string(),
    statusReason: z.string().nullable(),
    membershipRule: z.unknown(),
    ruleEvaluatedAt: timestamp.nullable(),
    ruleHeldAt: timestamp.nullable(),
    ruleHeldRemoveCount: z.number().int().nullable(),
  })),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

/** `GET /groups/:id/members`. */
export const getGroupsByIdMembersResponse = z.object({
  users: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    login: z.string(),
    email: z.string(),
    displayName: z.string(),
    status: z.string(),
    statusReason: z.string().nullable(),
    passwordSource: z.string(),
    passwordSourceHint: z.string().nullable(),
    kind: z.string(),
    orgUnitId: z.string().nullable(),
    personId: z.string().nullable(),
    sourceId: z.string().nullable(),
    sourceAnchor: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
    membershipOrigin: z.string(),
    membershipUpstream: z.string().nullable(),
  })),
  total: z.number().int(),
  page: z.number().int(),
  pageSize: z.number().int(),
});

/** `POST /groups/:id/rule/preview`. */
export const postGroupsByIdRulePreviewResponse = z.object({
  add: z.object({
    count: z.number().int(),
    users: z.array(z.object({
      id: uuid,
      login: z.string(),
      displayName: z.string(),
    })),
  }),
  remove: z.object({
    count: z.number().int(),
    users: z.array(z.object({ id: uuid, login: z.string(), displayName: z.string() })),
  }),
  keep: z.object({
    count: z.number().int(),
  }),
});

/** `POST /groups/:id/rule/apply`. */
export const postGroupsByIdRuleApplyResponse = z.object({
  added: z.number().int(),
  removed: z.number().int(),
});
