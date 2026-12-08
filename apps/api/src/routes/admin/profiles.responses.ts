import { z } from 'zod';

/**
 * What the routes in `profiles.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /targets/:id/profile`. */
export const getTargetsByIdProfileResponse = z.object({
  id: uuid,
  tenantId: uuid,
  targetSystemId: uuid,
  correlationKeyTemplate: z.string(),
  uniquenessStrategy: z.string(),
  maxUniquenessAttempts: z.number().int(),
  containerTemplate: z.string(),
  fallbackContainer: z.string(),
  attributeTemplates: z.unknown(),
  initialPasswordPolicy: z.unknown(),
  initialPasswordDelivery: z.string(),
  requirePasswordChangeAtFirstSignIn: z.boolean(),
  sensitiveApprovalReason: z.string().nullable(),
  sensitiveApprovedByUserId: uuid.nullable(),
  sensitiveApprovedAt: timestamp.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
  dataMinimization: z.object({
    sensitiveMappings: z.array(z.object({
      targetAttribute: z.string(),
      sourceField: z.literal('person.personalEmail'),
      classification: z.literal('sensitive'),
    })),
    approved: z.boolean(),
    approvalReason: z.string().nullable(),
    approvedByUserId: uuid.nullable(),
    approvedAt: timestamp.nullable(),
  }),
});

/** `POST /targets/:id/profile/preview`. */
export const postTargetsByIdProfilePreviewResponse = z.object({
  correlationKey: z.string().nullable(),
  taken: z.boolean(),
  container: z.string().nullable(),
  containerSource: z.enum(['orgUnit', 'template', 'override', 'fallback']),
  placesAccountsInContainers: z.boolean(),
  userPrincipalName: z.string().nullable(),
  attributes: z.record(z.string(), z.string()),
  problems: z.array(z.string()),
});

/** `POST /targets/:id/profile/preview-container`. */
export const postTargetsByIdProfilePreviewContainerResponse = z.object({
  container: z.string(),
  fallbackUsed: z.boolean(),
  missing: z.array(z.string()),
});
