import { z } from 'zod';

/**
 * What the routes in `restore-hold.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const timestamp = z.string().datetime();

/** `GET /restore-hold`. */
export const getRestoreHoldResponse = z.object({
  hold: z.object({
    backupName: z.string(),
    backupTakenAt: timestamp.nullable(),
    backupVersion: z.string().nullable(),
    restoredAt: timestamp,
  }).nullable(),
  mayResume: z.boolean(),
});

/** `POST /restore-hold/resume`. */
export const postRestoreHoldResumeResponse = z.object({
  resumed: z.boolean(),
});
