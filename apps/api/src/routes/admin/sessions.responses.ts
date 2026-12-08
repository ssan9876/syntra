import { z } from 'zod';

/**
 * What the routes in `sessions.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /users/:id/sessions`. */
export const getUsersByIdSessionsResponse = z.object({
  sessions: z.array(z.object({
    id: uuid,
    scope: z.enum(['portal', 'admin']),
    satisfiedFactor: z.string().nullable(),
    ip: z.string().nullable(),
    userAgent: z.string().nullable(),
    createdAt: timestamp,
    lastSeenAt: timestamp,
    absoluteExpiresAt: timestamp,
  })),
});

/** `POST /users/:id/sessions/revoke`. */
export const postUsersByIdSessionsRevokeResponse = z.object({
  sessionsRevoked: z.number().int(),
});

/** `POST /sessions/revoke`. */
export const postSessionsRevokeResponse = z.object({
  usersAffected: z.number().int(),
  sessionsRevoked: z.number().int(),
  logoutsEnqueued: z.number().int(),
});
