import { claimMappingListResponse, claimMappingRequest, claimMappingResponse, claimMappingSetRequest, idParam, logoutDeliveryListResponse, oidcClientRequest, oidcClientResponse, oidcClientWriteResponse, samlConfigRequest, samlConfigResponse, setupApplicationRequest, spMetadataImportRequest } from '@syntra/contracts';
import { applyClaimSetRequest, claimParams } from './protocol-apps.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  postApplicationsSetupResponse,
  postApplicationsByIdSamlImportResponse,
  getClaimSetsResponse,
  postClaimSetsResponse,
  postApplicationsByIdClaimsApplySetResponse,
} from './protocol-apps.responses.js';

/** The OpenAPI description of the routes in `protocol-apps.ts`. See openapi/describe.ts. */
export const protocolAppsOpenApi = describeAdminRoutes('Protocol applications', {
  'PUT /applications/:id/saml': {
    summary: 'Configure an application as a SAML service provider',
    description: 'Establishes the tenant\'s SAML signing key if it has none. An entity ID another application already holds is refused.',
    body: samlConfigRequest,
    params: idParam,
    heldForApproval: true,
    response: samlConfigResponse,
    readOnly: ['id', 'applicationId'],
  },
  'GET /applications/:id/saml': {
    summary: 'Get an application\'s SAML configuration',
    description: '`404` when the application has no SAML configuration.',
    params: idParam,
    response: samlConfigResponse,
    readOnly: ['id', 'applicationId'],
  },
  'GET /applications/:id/logout-deliveries': {
    summary: 'List the logout deliveries to an application',
    description:
      'The latest 50, newest first: OpenID Connect back-channel logout tokens, and SAML LogoutRequests sent over SOAP (`channel: back`) or carried by the browser (`channel: front`). `skipped` is a front-channel logout during a sign-out with no browser.',
    params: idParam,
    response: logoutDeliveryListResponse,
  },
  'POST /applications/setup': {
    response: postApplicationsSetupResponse,
    summary: 'Create an application with its sign-in configuration',
    description: 'The tile, its SAML (from metadata, or entity ID and ACS URLs) or OpenID Connect configuration, and its claims, in one transaction. An OpenID Connect client secret is returned once.',
    body: setupApplicationRequest,
    heldForApproval: true,
    status: 201,
  },
  'POST /applications/:id/saml/import': {
    response: postApplicationsByIdSamlImportResponse,
    summary: 'Configure SAML from the service provider\'s metadata',
    description: 'Metadata that would weaken the tenant\'s signing posture is refused unless the request explicitly accepts it.',
    body: spMetadataImportRequest,
    params: idParam,
    heldForApproval: true,
  },
  'PUT /applications/:id/oidc': {
    summary: 'Configure an application as an OpenID Connect client',
    description:
      'Creates the client, or replaces its settings. `clientSecret` is returned when the client is created and when `rotateSecret` is true, and is null otherwise; no read returns it.',
    body: oidcClientRequest,
    params: idParam,
    response: oidcClientWriteResponse,
    writeOnly: ['rotateSecret'],
    heldForApproval: true,
    readOnly: ['id', 'applicationId'],
    returnedOnce: ['clientSecret'],
  },
  'GET /applications/:id/oidc': {
    summary: 'Get an application\'s OpenID Connect configuration',
    description: '`404` when the application has no OpenID Connect configuration. Never the client secret.',
    params: idParam,
    response: oidcClientResponse,
    readOnly: ['id', 'tenantId', 'applicationId', 'createdAt', 'updatedAt'],
  },
  'GET /claim-sets': { response: getClaimSetsResponse, summary: 'List reusable claim mapping sets' },
  'POST /claim-sets': { response: postClaimSetsResponse, summary: 'Create a claim mapping set', body: claimMappingSetRequest, status: 201 },
  'DELETE /claim-sets/:id': { summary: 'Delete a claim mapping set', params: idParam, status: 204 },
  'POST /applications/:id/claims/apply-set': {
    summary: 'Apply a claim mapping set to an application',
    description: 'Answers with the mappings it added and those that were already present.',
    body: applyClaimSetRequest,
    params: idParam,
    response: postApplicationsByIdClaimsApplySetResponse,
  },
  'GET /applications/:id/claims': {
    summary: 'List an application\'s claim mappings',
    params: idParam,
    response: claimMappingListResponse,
  },
  'GET /applications/:id/claims/:claimId': {
    summary: 'Get one of an application\'s claim mappings',
    params: claimParams,
    response: claimMappingResponse,
    readOnly: ['id'],
  },
  'POST /applications/:id/claims': {
    summary: 'Add a claim mapping to an application',
    description: 'A mapping has no update: change one by removing it and adding the new one. A claim already mapped for the same protocol is refused with `409 claim-taken`.',
    body: claimMappingRequest,
    params: idParam,
    response: claimMappingResponse,
    readOnly: ['id'],
    status: 201,
  },
  'DELETE /applications/:id/claims/:claimId': {
    summary: 'Remove a claim mapping from an application',
    params: claimParams,
    status: 204,
  },
});
