import { z } from 'zod';
import { applicationAssignmentView, applicationIconRequest, applicationIconView, applicationResponse, assignApplicationRequest, assignmentCreatedResponse, assignmentParams, catalogCreateRequest, catalogCreateResponse, catalogTemplateRequest, createApplicationRequest, deleteApplicationRequest, deleteApplicationResponse, idParam, updateApplicationRequest } from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getApplicationsResponse,
  getCatalogResponse,
  postCatalogTemplatesResponse,
  getApplicationsByIdCatalogDraftResponse,
} from './applications.responses.js';

/** Set by the server on every application answer. */
const APPLICATION_READ_ONLY = ['id', 'tenantId', 'catalogKey', 'createdAt', 'updatedAt', 'icon'];
const ASSIGNMENT_READ_ONLY = ['id', 'tenantId', 'applicationId', 'createdAt'];

/** The OpenAPI description of the routes in `applications.ts`. See openapi/describe.ts. */
export const applicationsOpenApi = describeAdminRoutes('Applications', {
  'GET /applications': {
    response: getApplicationsResponse,
    summary: 'List applications',
    description:
      'Each application carries `icon`: its logo as a same-origin URL (a built-in mark, or an uploaded image served by the API), or null.',
  },
  'GET /catalog': {
    response: getCatalogResponse,
    summary: 'List the application catalog',
    description: 'The built-in entries (`source: builtin`), then the tenant\'s own (`source: tenant`, key `custom-<id>`).',
  },
  'POST /catalog/templates': {
    response: postCatalogTemplatesResponse,
    summary: 'Save a catalog entry',
    description: 'In the shape of a built-in entry. Every `{{variable}}` used must be declared, and each URL must be valid with the examples filled in.',
    body: catalogTemplateRequest,
    status: 201,
  },
  'DELETE /catalog/templates/:id': {
    summary: 'Delete a catalog entry',
    description: 'Applications made from it keep their configuration.',
    params: idParam,
    status: 204,
  },
  'GET /applications/:id/catalog-draft': {
    response: getApplicationsByIdCatalogDraftResponse,
    summary: 'A catalog entry pre-filled from an application',
    params: idParam,
  },
  'POST /applications/from-catalog': {
    summary: 'Create an application from a catalog entry',
    description: 'Establishes the tenant\'s SAML signing key first when the entry needs one.',
    body: catalogCreateRequest,
    response: catalogCreateResponse,
    status: 201,
  },
  'GET /applications/:id': {
    summary: 'Get an application',
    params: idParam,
    response: applicationResponse,
    readOnly: APPLICATION_READ_ONLY,
  },
  'POST /applications': {
    summary: 'Create an application',
    description: 'A `slug` another application already has is refused with `409 slug-taken`.',
    body: createApplicationRequest,
    response: applicationResponse,
    readOnly: APPLICATION_READ_ONLY,
    status: 201,
  },
  'PUT /applications/:id': {
    summary: 'Update an application',
    description: 'Fields left out are left as they are. `slug` cannot be changed.',
    body: updateApplicationRequest,
    params: idParam,
    response: applicationResponse,
    readOnly: APPLICATION_READ_ONLY,
  },
  'DELETE /applications/:id': {
    summary: 'Delete an application',
    description: [
      'Permanent. Removes the application with its SAML and OIDC configuration (freeing the entity ID, client_id and slug for reuse), claim mappings, assignments and logo,',
      'and revokes what was issued to it: OIDC access and refresh tokens, codes and grants, single-logout sessions and sign-ins in flight. Users lose single sign-on to it immediately.',
      "The tenant's signing keys, users and groups are not touched. `confirm` must be the application's name (`400 confirm-mismatch` otherwise).",
      'From the console: a session elevated within the step-up window (`403 step-up-required` otherwise). With an API token: the account must hold `access.delete` and the token scopes must name it; an empty scope list does not count (`403 forbidden` otherwise).',
      'Answers `409 application-in-use` while a catalog product grants it or a live access grant holds it. A second delete is `404`.',
      'Setting `status: inactive` (retire) is the reversible alternative.',
    ].join(' '),
    body: deleteApplicationRequest,
    params: idParam,
    response: deleteApplicationResponse,
  },
  'PUT /applications/:id/icon': {
    summary: 'Set or clear the logo of an application',
    description: [
      'A built-in mark by key, an uploaded PNG, JPEG or WebP as a base64 data URI (at most 64 KB decoded), or `null` to clear it.',
      'SVG is refused, and an image whose content does not match its declared type is refused.',
      'Any change also clears the legacy `iconUrl`. The uploaded image is served, to any signed-in session, at `/api/portal/applications/{id}/icon`.',
    ].join(' '),
    body: applicationIconRequest,
    params: idParam,
    response: z.object({ icon: applicationIconView }),
  },
  'GET /applications/:id/assignments': {
    summary: 'List who is assigned an application',
    params: idParam,
    response: z.object({ assignments: z.array(applicationAssignmentView) }),
  },
  'GET /applications/:id/assignments/:assignmentId': {
    summary: 'Get an application assignment',
    params: assignmentParams,
    response: applicationAssignmentView,
    readOnly: [...ASSIGNMENT_READ_ONLY, 'name'],
  },
  'POST /applications/:id/assignments': {
    summary: 'Assign an application to a user, group or org unit',
    description: 'Idempotent: assigning the same user, group or org unit again answers with the existing assignment.',
    body: assignApplicationRequest,
    params: idParam,
    response: assignmentCreatedResponse,
    readOnly: [...ASSIGNMENT_READ_ONLY, 'ok'],
    status: 201,
  },
  'DELETE /applications/:id/assignments/:assignmentId': {
    summary: 'Remove an application assignment',
    params: assignmentParams,
    status: 204,
  },
});
