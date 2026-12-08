import {
  idParam,
  upstreamDeleteQuery,
  upstreamGroupMappingsRequest,
  upstreamIdpRequest,
  upstreamTestResponse,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getUpstreamsResponse,
  postUpstreamsResponse,
  getUpstreamsByIdResponse,
  getUpstreamsByIdGroupMappingsResponse,
  putUpstreamsByIdGroupMappingsResponse,
} from './upstreams.responses.js';

/** The OpenAPI description of the routes in `upstreams.ts`. See openapi/describe.ts. */
export const upstreamsOpenApi = describeAdminRoutes('Upstream identity providers', {
  'GET /upstreams': { response: getUpstreamsResponse, summary: 'List upstream identity providers' },
  'POST /upstreams': {
    response: postUpstreamsResponse,
    summary: 'Register or change an upstream identity provider',
    description:
      'Creates the provider, or replaces every setting of the one that already has this `slug`. Omit `clientSecret` to keep the stored one. `createUsers` (just-in-time accounts) is off unless sent as `true`; with it on, a first sign-in creates an account only for an email address in a verified email domain of the tenant that no account and no person already has. Audited as `access.upstream_configured`.',
    body: upstreamIdpRequest,
    writeOnly: ['clientSecret'],
    heldForApproval: true,
    status: 201,
  },
  'GET /upstreams/:id': {
    response: getUpstreamsByIdResponse,
    summary: 'Read an upstream identity provider',
    description:
      'The provider, enabled or not, with `hasClientSecret` (never the secret), `linkCount` (accounts linked to it), `membershipCount` (group memberships its group mappings gave), `routingRules` (sign-in rules that send sign-ins to it), `verifiedEmailDomains` (the domains just-in-time accounts are created in) and `serviceProvider` (the addresses to register at the provider: the OIDC redirect URI, or the SAML entity ID, ACS URL and metadata URL).',
    params: idParam,
  },
  'POST /upstreams/:id/test': {
    summary: 'Test an upstream identity provider',
    description:
      'OIDC: reads the provider\'s discovery document through the outbound guard and checks its endpoints, signing keys and signing algorithms. SAML: reads the signing certificates on file; nothing is fetched. Signs nobody in. Audited as `access.upstream_tested`.',
    params: idParam,
    response: upstreamTestResponse,
  },
  'DELETE /upstreams/:id': {
    summary: 'Delete an upstream identity provider',
    description:
      'Removes the provider, its account links, its group mappings, the group memberships those mappings gave and its client secret. The accounts stay. `ackLinks` and `ackMemberships` are the `linkCount` and `membershipCount` that were read; `409 upstream-counts-changed` when either has moved. `409 upstream-in-use` while a sign-in rule sends sign-ins to it. Audited as `access.upstream_deleted`, and `federation.group_members_removed` per group.',
    params: idParam,
    query: upstreamDeleteQuery,
    status: 204,
  },
  'GET /upstreams/:id/group-mappings': {
    response: getUpstreamsByIdGroupMappingsResponse,
    summary: 'List the group mappings of an upstream identity provider',
    params: idParam,
  },
  'PUT /upstreams/:id/group-mappings': {
    response: putUpstreamsByIdGroupMappingsResponse,
    summary: 'Replace the group mappings of an upstream identity provider',
    description:
      'Each mapping names a group `value` exactly as the provider asserts it and the Syntra group it stands for. At sign-in the person is added to the mapped groups the provider asserts and removed from the ones it no longer asserts; only memberships this provider added are removed. A group no longer mapped loses those memberships at once. `409 group-source-owned` for a group synced from a directory source. Audited as `access.upstream_group_mappings_changed`.',
    params: idParam,
    body: upstreamGroupMappingsRequest,
    heldForApproval: true,
  },
});
