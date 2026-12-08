import { z } from 'zod';

/**
 * What the routes in `break-glass.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /break-glass/status`. */
export const getBreakGlassStatusResponse = z.object({
  activations: z.array(z.object({
    id: uuid,
    userId: uuid,
    status: z.string(),
    reason: z.string(),
    activatesAt: timestamp,
    expiresAt: timestamp.nullable(),
    displayName: z.string().nullable(),
  })),
  reviewsDue: z.number().int(),
  viewerActivationId: uuid.nullable(),
});

/** `GET /break-glass`. */
export const getBreakGlassResponse = z.object({
  activationDelayMinutes: z.number().int(),
  accounts: z.array(z.object({
    userId: uuid,
    login: z.string().nullable(),
    displayName: z.string().nullable(),
    status: z.string(),
    designatedByUserId: uuid,
    designatedAt: timestamp,
    credentialIssuedAt: timestamp,
  })),
  activations: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    userId: uuid,
    status: z.string(),
    reason: z.string(),
    durationMinutes: z.number(),
    requestedAt: timestamp,
    requestedFromIp: z.string().nullable(),
    activatesAt: timestamp,
    activatedAt: timestamp.nullable(),
    activatedBy: z.string().nullable(),
    approvedByUserId: z.string().nullable(),
    approverStepUpAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    endedAt: timestamp.nullable(),
    endedByUserId: uuid.nullable(),
    reviewStatus: z.string(),
    reviewedByUserId: z.string().nullable(),
    reviewedAt: timestamp.nullable(),
    reviewerStepUpAt: timestamp.nullable(),
    reviewNotes: z.string().nullable(),
    login: z.string().nullable(),
    displayName: z.string().nullable(),
  })),
  viewerUserId: uuid,
  policy: z.object({
    delayBounds: z.object({
      min: z.number().int(),
      max: z.number().int(),
      default: z.number().int(),
    }),
    durationBounds: z.object({
      min: z.number().int(),
      max: z.number().int(),
      default: z.number().int(),
    }),
    reasonMinLength: z.number().int(),
    reviewMinLength: z.number().int(),
    stepUpMaxAgeMinutes: z.number().int(),
  }),
});

/** `PUT /break-glass/settings`. */
export const putBreakGlassSettingsResponse = z.object({
  activationDelayMinutes: z.number().int(),
});

/** `POST /break-glass/accounts`. */
export const postBreakGlassAccountsResponse = z.object({
  credential: z.string(),
  userId: uuid,
});

/** `POST /break-glass/activations/:id/approve`. */
export const postBreakGlassActivationsByIdApproveResponse = z.object({
  activation: z.object({
    id: uuid,
    userId: uuid,
    status: z.string(),
    reason: z.string(),
    durationMinutes: z.number(),
    requestedAt: timestamp,
    requestedFromIp: z.string().nullable(),
    activatesAt: timestamp,
    activatedAt: timestamp.nullable(),
    activatedBy: z.string().nullable(),
    approvedByUserId: uuid.nullable(),
    approverStepUpAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    endedAt: timestamp.nullable(),
    endedByUserId: z.string().nullable(),
    reviewStatus: z.string(),
    reviewedByUserId: z.string().nullable(),
    reviewedAt: timestamp.nullable(),
    reviewerStepUpAt: timestamp.nullable(),
    reviewNotes: z.string().nullable(),
  }),
});

/** `POST /break-glass/activations/:id/end`. */
export const postBreakGlassActivationsByIdEndResponse = z.object({
  activation: z.object({
    id: uuid,
    userId: uuid,
    status: z.string(),
    reason: z.string(),
    durationMinutes: z.number(),
    requestedAt: timestamp,
    requestedFromIp: z.string().nullable(),
    activatesAt: timestamp,
    activatedAt: timestamp.nullable(),
    activatedBy: z.string().nullable(),
    approvedByUserId: uuid.nullable(),
    approverStepUpAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    endedAt: timestamp.nullable(),
    endedByUserId: uuid.nullable(),
    reviewStatus: z.string(),
    reviewedByUserId: z.string().nullable(),
    reviewedAt: timestamp.nullable(),
    reviewerStepUpAt: timestamp.nullable(),
    reviewNotes: z.string().nullable(),
  }),
});

/** `POST /break-glass/activations/:id/review`. */
export const postBreakGlassActivationsByIdReviewResponse = z.object({
  activation: z.object({
    id: uuid,
    userId: uuid,
    status: z.string(),
    reason: z.string(),
    durationMinutes: z.number(),
    requestedAt: timestamp,
    requestedFromIp: z.string().nullable(),
    activatesAt: timestamp,
    activatedAt: timestamp.nullable(),
    activatedBy: z.string().nullable(),
    approvedByUserId: uuid.nullable(),
    approverStepUpAt: timestamp.nullable(),
    expiresAt: timestamp.nullable(),
    endedAt: timestamp.nullable(),
    endedByUserId: uuid.nullable(),
    reviewStatus: z.string(),
    reviewedByUserId: uuid.nullable(),
    reviewedAt: timestamp.nullable(),
    reviewerStepUpAt: timestamp.nullable(),
    reviewNotes: z.string().nullable(),
  }),
});

/** `POST /break-glass/accounts/:userId/rotate`. */
export const postBreakGlassAccountsByUserIdRotateResponse = z.object({
  credential: z.string(),
  userId: z.string(),
});
