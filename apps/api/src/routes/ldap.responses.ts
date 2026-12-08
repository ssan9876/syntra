import { z } from 'zod';

/**
 * What the routes in `ldap.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();

/** `PUT /applications/:id/ldap`. */
export const putApplicationsByIdLdapResponse = z.object({
  applicationId: uuid,
  baseDn: z.string(),
  attributeMapping: z.record(z.string(), z.enum(['login', 'email', 'displayName', 'givenName', 'familyName', 'externalId'])),
  primaryPasswordAllowed: z.boolean(),
  personBindDn: z.string(),
  serviceBindDn: z.string(),
});

/** `GET /applications/:id/ldap`. */
export const getApplicationsByIdLdapResponse = z.object({
  applicationId: z.string(),
  baseDn: z.string(),
  attributeMapping: z.record(z.string(), z.enum(['login', 'email', 'displayName', 'givenName', 'familyName', 'externalId'])),
  primaryPasswordAllowed: z.boolean(),
  personBindDn: z.string(),
  serviceBindDn: z.string(),
});
