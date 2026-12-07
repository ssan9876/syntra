import { whoamiResponse } from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';

/** The OpenAPI description of the route in `whoami.ts`. See openapi/describe.ts. */
export const whoamiOpenApi = describeAdminRoutes('Caller', {
  'GET /whoami': {
    summary: 'Read the account, tenant and credential of this request',
    description:
      'For a token: its id, name, expiry and own scopes. `permissions` is what the server enforces tenant-wide: the account\'s roles, narrowed to the token\'s scopes. A role assigned within one org unit is not listed.',
    response: whoamiResponse,
    readOnly: ['account', 'tenant', 'credential', 'permissions'],
  },
});
