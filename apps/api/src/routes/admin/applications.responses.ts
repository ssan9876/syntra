import { z } from 'zod';

/**
 * What the routes in `applications.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /applications`. */
export const getApplicationsResponse = z.object({
  applications: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    name: z.string(),
    slug: z.string(),
    description: z.string().nullable(),
    iconUrl: z.string().nullable(),
    launchUrl: z.string().nullable(),
    type: z.string(),
    category: z.string().nullable(),
    catalogKey: z.string().nullable(),
    visibility: z.string(),
    status: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    icon: z.object({
      kind: z.enum(['builtin', 'image']),
      key: z.enum(['calendar', 'mail', 'chat', 'video', 'documents', 'files', 'wiki', 'rota', 'clinical', 'pharmacy', 'learning', 'hr', 'finance', 'expenses', 'crm', 'helpdesk', 'analytics', 'security', 'building', 'globe']).optional(),
      url: z.string(),
      contentType: z.enum(['image/png', 'image/jpeg', 'image/webp']).optional(),
      bytes: z.number().int().optional(),
    }).nullable(),
  })),
});

/** `GET /catalog`. */
export const getCatalogResponse = z.object({
  entries: z.array(z.object({
    key: z.string(),
    name: z.string(),
    category: z.enum(['security', 'collaboration', 'productivity', 'engineering', 'itsm', 'other']),
    description: z.string(),
    docsUrl: z.string(),
    variables: z.array(z.object({
      key: z.string(),
      label: z.string(),
      example: z.string(),
      hint: z.string().optional(),
    })),
    saml: z.object({
      spEntityId: z.string(),
      acsUrls: z.array(z.string()),
      nameIdFormat: z.string(),
      claims: z.array(z.object({
        claimName: z.string(),
        nameFormat: z.string().optional(),
        sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
        sourceField: z.string().nullable().optional(),
        multiValued: z.boolean().optional(),
        literalValue: z.string().optional(),
        releaseScope: z.string().optional(),
      })),
      sloUrl: z.string().nullable().optional(),
      sloBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']).optional(),
      wantAuthnRequestsSigned: z.boolean().optional(),
      nameIdClaim: z.string().nullable().optional(),
    }).optional(),
    source: z.enum(['tenant', 'builtin']),
    launchUrl: z.string().optional(),
    oidc: z.object({
      redirectUris: z.array(z.string()),
      scopes: z.array(z.string()),
      claims: z.array(z.object({
        claimName: z.string(),
        nameFormat: z.string().optional(),
        sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
        sourceField: z.string().optional(),
        literalValue: z.string().optional(),
        releaseScope: z.string().optional(),
        multiValued: z.boolean().optional(),
      })),
      postLogoutRedirectUris: z.array(z.string()).optional(),
    }).optional(),
  })),
});

/** `POST /catalog/templates`. */
export const postCatalogTemplatesResponse = z.object({
  key: z.string(),
  name: z.string(),
  category: z.enum(['security', 'collaboration', 'productivity', 'engineering', 'itsm', 'other']),
  description: z.string(),
  docsUrl: z.string(),
  launchUrl: z.string().optional(),
  variables: z.array(z.object({
    key: z.string(),
    label: z.string(),
    example: z.string(),
    hint: z.string().optional(),
  })),
  saml: z.object({
    claims: z.array(z.object({
      claimName: z.string(),
      sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
      sourceField: z.string().nullable().optional(),
      nameFormat: z.string().optional(),
      literalValue: z.string().optional(),
      releaseScope: z.string().optional(),
      multiValued: z.boolean().optional(),
    })),
    acsUrls: z.array(z.string()),
    spEntityId: z.string(),
    nameIdFormat: z.string(),
    wantAuthnRequestsSigned: z.boolean().optional(),
    nameIdClaim: z.string().nullable().optional(),
    sloUrl: z.string().optional(),
    sloBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']).optional(),
  }).optional(),
  source: z.string(),
  oidc: z.object({
    claims: z.array(z.object({
      claimName: z.string(),
      nameFormat: z.string().optional(),
      sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
      multiValued: z.boolean().optional(),
      releaseScope: z.string().nullable().optional(),
      sourceField: z.string().optional(),
      literalValue: z.string().optional(),
    })),
    scopes: z.array(z.string()),
    redirectUris: z.array(z.string()),
    postLogoutRedirectUris: z.array(z.string()).optional(),
  }).optional(),
});

/** `GET /applications/:id/catalog-draft`. */
export const getApplicationsByIdCatalogDraftResponse = z.object({
  name: z.string(),
  category: z.enum(['security', 'collaboration', 'productivity', 'engineering', 'itsm', 'other']).nullable(),
  description: z.string().nullable(),
  launchUrl: z.string().nullable().optional(),
  variables: z.array(z.object({
    key: z.string(),
    label: z.string(),
    example: z.string(),
  })),
  oidc: z.object({
    redirectUris: z.array(z.string()),
    postLogoutRedirectUris: z.array(z.string()).optional(),
    scopes: z.array(z.string()),
    claims: z.array(z.object({
      claimName: z.string(),
      nameFormat: z.string().optional(),
      sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
      releaseScope: z.string().nullable().optional(),
      multiValued: z.boolean().optional(),
      sourceField: z.string().optional(),
      literalValue: z.string().optional(),
    })),
  }).optional(),
  docsUrl: z.string().optional(),
  saml: z.object({
    spEntityId: z.string(),
    acsUrls: z.array(z.string()),
    nameIdFormat: z.string(),
    nameIdClaim: z.string().nullable().optional(),
    sloUrl: z.string().optional(),
    sloBinding: z.enum(['HTTP-POST', 'HTTP-Redirect']).optional(),
    wantAuthnRequestsSigned: z.boolean().optional(),
    claims: z.array(z.object({
      claimName: z.string(),
      nameFormat: z.string().optional(),
      sourceKind: z.enum(['user', 'person', 'contract', 'attribute', 'groups', 'literal']),
      sourceField: z.string().optional(),
      literalValue: z.string().optional(),
      releaseScope: z.string().optional(),
      multiValued: z.boolean().optional(),
    })),
  }).optional(),
});
