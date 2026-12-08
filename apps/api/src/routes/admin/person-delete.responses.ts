import { z } from 'zod';

/**
 * What the routes in `person-delete.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

/** `GET /person-purge-policy`. */
export const getPersonPurgePolicyResponse = z.object({
  afterDays: z.unknown().nullable(),
});

/** `PUT /person-purge-policy`. */
export const putPersonPurgePolicyResponse = z.object({
  afterDays: z.number().int().nullable(),
});
