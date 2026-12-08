import { z } from 'zod';

/**
 * What the routes in `tokens.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /users/:id/tokens`. */
export const getUsersByIdTokensResponse = z.object({
  tokens: z.array(z.object({
    id: uuid,
    name: z.string(),
    scopes: z.array(z.string()),
    expiresAt: timestamp.nullable(),
    lastUsedAt: timestamp.nullable(),
    createdAt: timestamp,
    createdBy: uuid.nullable(),
  })),
});

/** `POST /users/:id/tokens`. */
export const postUsersByIdTokensResponse = z.object({
  id: uuid,
  token: z.string(),
  expiresAt: timestamp.nullable(),
});
