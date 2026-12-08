import { z } from 'zod';

/**
 * What the routes in `protocol-apps.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();

/** `POST /applications/setup`. */
export const postApplicationsSetupResponse = z.object({
  applicationId: uuid,
  slug: z.string(),
  name: z.string(),
  protocol: z.enum(['saml', 'oidc', 'bookmark']),
  clientId: z.string().nullable().optional(),
  clientSecret: z.string().optional(),
});

/** `POST /applications/:id/saml/import`. */
export const postApplicationsByIdSamlImportResponse = z.object({
  id: uuid,
  applicationId: uuid,
  spEntityId: z.string(),
  acsUrls: z.array(z.string()),
  defaultAcsUrl: z.string().nullable(),
  acsBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']),
  nameIdFormat: z.string(),
  nameIdClaim: z.string().nullable(),
  spCertificates: z.array(z.string()),
  wantAuthnRequestsSigned: z.boolean(),
  encryptAssertions: z.boolean(),
  signResponse: z.boolean(),
  encryptionCertificate: z.string().nullable(),
  sloUrl: z.string().nullable(),
  sloBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']),
  sloSoapUrl: z.string().nullable(),
  sloPropagate: z.boolean(),
  allowIdpInitiated: z.boolean(),
  wsFedEnabled: z.boolean(),
  assertionLifetimeMs: z.number(),
});

/** `GET /claim-sets`. */
export const getClaimSetsResponse = z.object({
  sets: z.array(z.object({
    id: uuid,
    name: z.string(),
    description: z.string().nullable(),
    protocol: z.enum(['saml', 'oidc']),
    mappings: z.array(z.object({
      protocol: z.enum(['saml', 'oidc']),
      claimName: z.string(),
      nameFormat: z.string(),
      sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
      sourceField: z.string().nullable(),
      contractStrategy: z.enum(['primary', 'lowestSequence']),
      literalValue: z.string().nullable(),
      releaseScope: z.string().nullable(),
      multiValued: z.boolean(),
    })),
  })),
});

/** `POST /claim-sets`. */
export const postClaimSetsResponse = z.object({
  id: uuid,
  name: z.string(),
  description: z.string().nullable(),
  protocol: z.enum(['saml', 'oidc']),
  mappings: z.array(z.object({
    protocol: z.enum(['saml', 'oidc']),
    claimName: z.string(),
    nameFormat: z.string(),
    sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
    sourceField: z.string().nullable(),
    contractStrategy: z.enum(['primary', 'lowestSequence']),
    literalValue: z.string().nullable(),
    releaseScope: z.string().nullable(),
    multiValued: z.boolean(),
  })),
});

/** `POST /applications/:id/claims/apply-set`. */
export const postApplicationsByIdClaimsApplySetResponse = z.object({
  added: z.number(),
  alreadyPresent: z.number(),
});
