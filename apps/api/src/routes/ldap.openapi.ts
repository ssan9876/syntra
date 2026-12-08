import {
  appPasswordCreateRequest,
  appPasswordCreated,
  appPasswordListResponse,
  idParam,
  ldapBindActivityResponse,
  ldapConfigRequest,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../openapi/describe.js';
import { appPasswordParams } from './ldap.js';
import {
  putApplicationsByIdLdapResponse,
  getApplicationsByIdLdapResponse,
} from './ldap.responses.js';

/** The OpenAPI description of the administration routes in `ldap.ts`. */
export const ldapOpenApi = describeAdminRoutes('LDAP applications', {
  'GET /applications/:id/ldap': { summary: "Read an LDAP application's directory settings", params: idParam, response: getApplicationsByIdLdapResponse },
  'PUT /applications/:id/ldap': {
    response: putApplicationsByIdLdapResponse,
    summary: "Set an LDAP application's base DN, attribute mapping and password rule",
    description:
      'A base DN left out keeps the current one; on the first save it defaults to `dc=<tenant-slug>,dc=syntra`, or `dc=<app-slug>,dc=<tenant-slug>,dc=syntra` when that is taken. Base DNs are unique across the installation.',
    body: ldapConfigRequest,
    params: idParam,
  },
  'GET /applications/:id/ldap/activity': {
    summary: "List an LDAP application's recent binds and current bind blocks",
    description:
      'The 10 newest `ldap.bind` audit events of the application, and the logins and addresses the bind throttle is refusing now. An address block applies to every LDAP application of the tenant. Read-only.',
    params: idParam,
    response: ldapBindActivityResponse,
  },
  'GET /users/:id/app-passwords': {
    summary: "List a login's app passwords",
    description: 'Revoked and expired ones included. `expiresAt` is null for one that never expires.',
    params: idParam,
    response: appPasswordListResponse,
  },
  'POST /users/:id/app-passwords': {
    summary: 'Create an app password for a service account',
    description:
      'The response carries the password once. It cannot be read back. `expiresAt` is optional: left out or null, the app password never expires; a bind after it is refused.',
    body: appPasswordCreateRequest,
    params: idParam,
    response: appPasswordCreated,
    returnedOnce: ['password'],
    status: 201,
  },
  'DELETE /users/:id/app-passwords/:appPasswordId': {
    summary: 'Revoke an app password',
    params: appPasswordParams,
    status: 204,
  },
});
