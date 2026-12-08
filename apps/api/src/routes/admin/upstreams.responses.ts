import { z } from 'zod';

/**
 * What the routes in `upstreams.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();

/** `GET /upstreams`. */
export const getUpstreamsResponse = z.object({
  upstreams: z.array(z.object({
    id: uuid,
    slug: z.string(),
    name: z.string(),
    protocol: z.enum(['saml', 'oidc']),
    enabled: z.boolean(),
    issuerUrl: z.string().nullable(),
    clientId: z.string().nullable(),
    scopes: z.array(z.string()),
    idpEntityId: z.string().nullable(),
    ssoUrl: z.string().nullable(),
    idpSloUrl: z.string().nullable(),
    ssoBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']),
    idpCertificates: z.array(z.string()),
    wantAssertionsSigned: z.boolean(),
    loginAttribute: z.string(),
    emailAttribute: z.string(),
    displayNameAttribute: z.string(),
    groupsAttribute: z.string().nullable(),
    createUsers: z.boolean(),
    allowLoginAdoption: z.boolean(),
    refreshOnLogin: z.boolean(),
    defaultOrgUnitId: z.string().nullable(),
  })),
});

/** `POST /upstreams`. */
export const postUpstreamsResponse = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  protocol: z.enum(['saml', 'oidc']),
  enabled: z.boolean(),
  issuerUrl: z.string().nullable(),
  clientId: z.string().nullable(),
  scopes: z.array(z.string()),
  idpEntityId: z.string().nullable(),
  ssoUrl: z.string().nullable(),
  idpSloUrl: z.string().nullable(),
  ssoBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']),
  idpCertificates: z.array(z.string()),
  wantAssertionsSigned: z.boolean(),
  loginAttribute: z.string(),
  emailAttribute: z.string(),
  displayNameAttribute: z.string(),
  groupsAttribute: z.string().nullable(),
  createUsers: z.boolean(),
  allowLoginAdoption: z.boolean(),
  refreshOnLogin: z.boolean(),
  defaultOrgUnitId: z.string().nullable(),
});

/** `GET /upstreams/:id`. */
export const getUpstreamsByIdResponse = z.object({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  protocol: z.enum(['saml', 'oidc']),
  enabled: z.boolean(),
  issuerUrl: z.string().nullable(),
  clientId: z.string().nullable(),
  scopes: z.array(z.string()),
  idpEntityId: z.string().nullable(),
  ssoUrl: z.string().nullable(),
  idpSloUrl: z.string().nullable(),
  ssoBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']),
  idpCertificates: z.array(z.string()),
  wantAssertionsSigned: z.boolean(),
  loginAttribute: z.string(),
  emailAttribute: z.string(),
  displayNameAttribute: z.string(),
  groupsAttribute: z.string().nullable(),
  createUsers: z.boolean(),
  allowLoginAdoption: z.boolean(),
  refreshOnLogin: z.boolean(),
  defaultOrgUnitId: z.string().nullable(),
  hasClientSecret: z.boolean(),
  linkCount: z.number().int(),
  membershipCount: z.number().int(),
  routingRules: z.array(z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
  })),
  verifiedEmailDomains: z.array(z.string()),
  serviceProvider: z.object({
    redirectUri: z.string().optional(),
    entityId: z.string().optional(),
    acsUrl: z.string().optional(),
    metadataUrl: z.string().optional(),
  }),
});

/** `GET /upstreams/:id/group-mappings`. */
export const getUpstreamsByIdGroupMappingsResponse = z.object({
  mappings: z.array(z.object({
    id: uuid,
    value: z.string(),
    groupId: uuid,
    groupName: z.string(),
    groupStatus: z.string(),
  })),
});

/** `PUT /upstreams/:id/group-mappings`. */
export const putUpstreamsByIdGroupMappingsResponse = z.object({
  mappings: z.array(z.object({
    id: uuid,
    value: z.string(),
    groupId: uuid,
    groupName: z.string(),
    groupStatus: z.string(),
  })),
  added: z.number().int(),
  removed: z.number().int(),
  membershipsRemoved: z.number().int(),
});
