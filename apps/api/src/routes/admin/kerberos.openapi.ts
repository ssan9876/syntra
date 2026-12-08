import { kerberosKeytabRequest, kerberosSettingsRequest } from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getKerberosResponse,
  putKerberosResponse,
  putKerberosKeytabResponse,
  deleteKerberosKeytabResponse,
} from './kerberos.responses.js';

/** The OpenAPI description of the routes in `kerberos.ts`. See openapi/describe.ts. */
export const kerberosOpenApi = describeAdminRoutes('Windows sign-in', {
  'GET /kerberos': { response: getKerberosResponse, summary: 'Read the Windows sign-in (Kerberos) settings' },
  'PUT /kerberos': { response: putKerberosResponse, summary: 'Save the Windows sign-in settings', body: kerberosSettingsRequest },
  'PUT /kerberos/keytab': {
    response: putKerberosKeytabResponse,
    summary: 'Upload the service keytab; only AES keys are kept',
    body: kerberosKeytabRequest,
  },
  'DELETE /kerberos/keytab': { response: deleteKerberosKeytabResponse, summary: 'Remove the service keys and turn Windows sign-in off' },
});
