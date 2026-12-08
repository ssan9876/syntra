import { z } from 'zod';

/**
 * What the routes in `rules.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /targets/:id/rules`. */
export const getTargetsByIdRulesResponse = z.object({
  rules: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    targetSystemId: uuid,
    name: z.string(),
    description: z.string().nullable(),
    condition: z.unknown(),
    grantsAccount: z.boolean(),
    enabled: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
    entitlements: z.array(z.object({
      id: uuid,
      tenantId: uuid,
      ruleId: uuid,
      entitlementId: uuid,
    })),
  })),
});

/** `PUT /targets/:id/rules`. */
export const putTargetsByIdRulesResponse = z.object({
  id: uuid,
});

/** `POST /targets/:id/rules/impact`. */
export const postTargetsByIdRulesImpactResponse = z.object({
  matchedPersons: z.number().int(),
  totalPersons: z.number().int(),
  wouldGrant: z.number().int(),
  wouldRevoke: z.number().int(),
  sample: z.array(z.object({
    personId: uuid,
    displayName: z.string(),
  })),
  sodIntroduced: z.number().int(),
  sodIntroducedCritical: z.number().int(),
  sodSample: z.array(z.object({
    personId: z.string(),
    ruleName: z.string(),
  })),
});
