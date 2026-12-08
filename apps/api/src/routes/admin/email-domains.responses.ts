import { z } from 'zod';

/**
 * What the routes in `email-domains.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /email-domains`. */
export const getEmailDomainsResponse = z.array(z.object({
  id: uuid,
  domain: z.string(),
  record: z.string(),
  verifiedAt: timestamp.nullable(),
  lastCheckedAt: timestamp.nullable(),
  lastCheckError: z.string().nullable(),
  createdAt: timestamp,
}));

/** `POST /email-domains`. */
export const postEmailDomainsResponse = z.object({
  id: uuid,
  domain: z.string(),
  record: z.string(),
  verifiedAt: timestamp.nullable(),
  lastCheckedAt: timestamp.nullable(),
  lastCheckError: z.string().nullable(),
  createdAt: timestamp,
});

/** `POST /email-domains/:id/verify`. */
export const postEmailDomainsByIdVerifyResponse = z.object({
  id: uuid,
  domain: z.string(),
  record: z.string(),
  verifiedAt: timestamp.nullable(),
  lastCheckedAt: timestamp.nullable(),
  lastCheckError: z.string().nullable(),
  createdAt: timestamp,
});
