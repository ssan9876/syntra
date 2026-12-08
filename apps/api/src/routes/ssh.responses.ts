import { z } from 'zod';

/**
 * What the routes in `ssh.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

/** `POST /ssh/ca/rotate`. */
export const postSshCaRotateResponse = z.object({
  kid: z.string(),
  outgoingKid: z.string().nullable(),
});
