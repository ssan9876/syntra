import { appPasswordCreateRequest, idParam, ldapConfigRequest } from '@syntra/contracts';
import { describeAdminRoutes } from '../openapi/describe.js';
import { appPasswordParams } from './ldap.js';

/** The OpenAPI description of the administration routes in `ldap.ts`. */
export const ldapOpenApi = describeAdminRoutes('LDAP applications', {
  'GET /applications/:id/ldap': { summary: "Read an LDAP application's directory settings", params: idParam },
  'PUT /applications/:id/ldap': {
    summary: "Set an LDAP application's base DN, attribute mapping and password rule",
    description:
      'A base DN left out keeps the current one; on the first save it defaults to `dc=<tenant-slug>,dc=syntra`, or `dc=<app-slug>,dc=<tenant-slug>,dc=syntra` when that is taken. Base DNs are unique across the installation.',
    body: ldapConfigRequest,
    params: idParam,
  },
  'GET /users/:id/app-passwords': { summary: "List a login's app passwords", params: idParam },
  'POST /users/:id/app-passwords': {
    summary: 'Create an app password for a service account',
    description: 'The response carries the password once. It cannot be read back.',
    body: appPasswordCreateRequest,
    params: idParam,
    status: 201,
  },
  'DELETE /users/:id/app-passwords/:appPasswordId': {
    summary: 'Revoke an app password',
    params: appPasswordParams,
    status: 204,
  },
});
