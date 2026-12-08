import { z } from 'zod';

/**
 * What the routes in `change-control.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /change-control`. */
export const getChangeControlResponse = z.object({
  classes: z.array(z.string()),
  catalog: z.array(z.object({
    key: z.string(),
    label: z.string(),
    description: z.string(),
    approverPermission: z.string(),
  })),
  privilegedPermissions: z.array(z.string()),
  requests: z.array(z.object({
    id: uuid,
    changeClass: z.string(),
    operation: z.string(),
    targetType: z.string(),
    targetId: uuid.nullable(),
    summary: z.string(),
    proposed: z.unknown(),
    baseRevision: z.string(),
    reason: z.string(),
    status: z.string(),
    requestedByUserId: uuid,
    requestedAt: timestamp,
    expiresAt: timestamp,
    decidedByUserId: uuid.nullable(),
    decidedAt: timestamp.nullable(),
    deciderStepUpAt: timestamp.nullable(),
    decisionNote: z.string().nullable(),
    closedReason: z.string().nullable(),
    result: z.unknown(),
  })),
  viewerUserId: uuid,
  policy: z.object({
    approvalWindowHours: z.number().int(),
    stepUpMaxAgeMinutes: z.number().int(),
    reasonMinLength: z.number().int(),
  }),
});

/** `PUT /change-control/policy`. */
export const putChangeControlPolicyResponse = z.object({
  classes: z.array(z.string()),
});

/** `POST /change-control/requests/:id/approve`. */
export const postChangeControlRequestsByIdApproveResponse = z.object({
  changeRequest: z.object({
    id: uuid,
    changeClass: z.string(),
    operation: z.string(),
    targetType: z.string(),
    targetId: uuid.nullable(),
    summary: z.string(),
    proposed: z.unknown(),
    baseRevision: z.string(),
    reason: z.string(),
    status: z.string(),
    requestedByUserId: uuid,
    requestedAt: timestamp,
    expiresAt: timestamp,
    decidedByUserId: uuid.nullable(),
    decidedAt: timestamp.nullable(),
    deciderStepUpAt: timestamp.nullable(),
    decisionNote: z.string().nullable(),
    closedReason: z.string().nullable(),
    result: z.unknown(),
  }),
  result: z.unknown(),
});

/** `POST /change-control/requests/:id/withdraw`. */
export const postChangeControlRequestsByIdWithdrawResponse = z.object({
  changeRequest: z.object({
    id: uuid,
    changeClass: z.string(),
    operation: z.string(),
    targetType: z.string(),
    targetId: uuid.nullable(),
    summary: z.string(),
    proposed: z.unknown(),
    baseRevision: z.string(),
    reason: z.string(),
    status: z.string(),
    requestedByUserId: uuid,
    requestedAt: timestamp,
    expiresAt: timestamp,
    decidedByUserId: z.string().nullable(),
    decidedAt: timestamp.nullable(),
    deciderStepUpAt: timestamp.nullable(),
    decisionNote: z.string().nullable(),
    closedReason: z.string().nullable(),
    result: z.unknown(),
  }),
});
