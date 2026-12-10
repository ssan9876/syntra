import { createScimSourceRequest, createSourceRequest, idParam, setMappingsRequest, testConnectionRequest, updateSourceRequest } from '@syntra/contracts';
import { deleteQuery } from './sources.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getSourcesResponse,
  getSourcesMappingDefaultsResponse,
  getSourcesByIdResponse,
  getSourcesByIdMappingsResponse,
  postSourcesTestResponse,
  postSourcesResponse,
  patchSourcesByIdResponse,
  putSourcesByIdMappingsResponse,
  postSourcesByIdTestResponse,
  postSourcesByIdRunResponse,
} from './sources.responses.js';

/** The OpenAPI description of the routes in `sources.ts`. See openapi/describe.ts. */
export const sourcesOpenApi = describeAdminRoutes('Directory sources', {
  'GET /sources': { response: getSourcesResponse, summary: 'List directory sources' },
  'GET /sources/mapping-defaults': {
    response: getSourcesMappingDefaultsResponse,
    summary: 'Read the default attribute mappings and assignable fields',
    description: 'The per-directory-flavour defaults a new mapping starts from, and the fields a mapping may write.',
  },
  'GET /sources/:id': { response: getSourcesByIdResponse, summary: 'Read a directory source and the objects it owns', params: idParam },
  'GET /sources/:id/mappings': { response: getSourcesByIdMappingsResponse, summary: "Read a directory source's attribute mappings", params: idParam },
  'POST /sources/test': {
    response: postSourcesTestResponse,
    summary: 'Test an unsaved directory connection and discover its schema',
    description:
      'Nothing is saved. A failed connection is reported in the response, not as an error. Naming a saved `sourceId` without a password reuses the stored credential only for that source\'s saved address and transport; a request that changes either must supply the password.',
    body: testConnectionRequest,
  },
  'POST /sources': { response: postSourcesResponse, summary: 'Create a directory source', body: createSourceRequest, status: 201 },
  'POST /sources/scim': {
    response: postSourcesResponse,
    summary: 'Create the SCIM source',
    description:
      'The source that owns what an identity provider pushes to `/scim/v2`. One per tenant: a second is refused with `409 scim-source-exists`. It has no connection, schedule or write-back. Audited as `source.create`.',
    body: createScimSourceRequest,
    status: 201,
  },
  'PATCH /sources/:id': {
    response: patchSourcesByIdResponse,
    summary: 'Update a directory source',
    description:
      'An update with `bindPassword` or `config` is held for a second administrator when the tenant holds directory source and HR source credentials.',
    body: updateSourceRequest,
    params: idParam,
    heldForApproval: true,
  },
  'DELETE /sources/:id': {
    summary: 'Delete a directory source',
    description:
      'Deleting a source that owns users, groups or organizational units requires `?confirm=true` together with the three `ack*` counts the caller was shown; if the counts no longer match, the delete is refused rather than applied to numbers nobody confirmed.',
    query: deleteQuery,
    params: idParam,
    status: 204,
  },
  'PUT /sources/:id/mappings': {
    response: putSourcesByIdMappingsResponse,
    summary: "Replace a directory source's attribute mappings",
    body: setMappingsRequest,
    params: idParam,
  },
  'POST /sources/:id/test': {
    response: postSourcesByIdTestResponse,
    summary: 'Test the connection of a saved directory source',
    description: 'A failed connection is reported in the response, not as an error.',
    params: idParam,
  },
  'POST /sources/:id/run': {
    response: postSourcesByIdRunResponse,
    summary: 'Start a directory sync run now',
    description:
      'Queues a background run and answers 202 with the run record; follow it with `GET /api/admin/sync-runs/{id}`. Answers 503 when the job scheduler is not running.',
    params: idParam,
    status: 202,
  },
});
