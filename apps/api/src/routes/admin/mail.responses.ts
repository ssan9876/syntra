import { z } from 'zod';

/**
 * What the routes in `mail.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

/** `GET /mail`. */
export const getMailResponse = z.object({
  transport: z.enum(['smtp', 'graph']),
  server: z.string(),
  from: z.string(),
  recipient: z.string(),
  warning: z.string().nullable(),
});

/** `POST /mail/test`. */
export const postMailTestResponse = z.object({
  ok: z.boolean(),
  to: z.string(),
  server: z.string(),
  message: z.string(),
  warning: z.string().nullable(),
});
