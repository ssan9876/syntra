import { z } from 'zod';

/**
 * What the routes in `update.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const timestamp = z.string().datetime();

/** `GET /update`. */
export const getUpdateResponse = z.object({
  current: z.string(),
  updatable: z.boolean(),
  reason: z.string().nullable(),
  latest: z.unknown(),
  updateAvailable: z.boolean(),
  progress: z.unknown(),
});

/** `GET /update/status`. */
export const getUpdateStatusResponse = z.object({
  progress: z.unknown().nullable(),
});

/** `GET /update/preflight`. */
export const getUpdatePreflightResponse = z.object({
  target: z.string().nullable(),
  ready: z.boolean(),
  releases: z.array(z.object({
    version: z.string(),
    released: timestamp.nullable(),
    notes: z.string(),
  })),
  checks: z.array(z.object({
    id: z.enum(['backups', 'releases', 'release-files', 'migrations', 'disk']),
    status: z.enum(['info', 'warn', 'pass', 'fail']),
    title: z.string(),
    detail: z.string(),
    items: z.array(z.string()).optional(),
    href: z.string().optional(),
  })),
});

/** `POST /update`. */
export const postUpdateResponse = z.object({
  started: z.boolean(),
  from: z.string(),
  to: z.string(),
});
