import {
  idParam,
  radiusClientCreateRequest,
  radiusClientSecretResponse,
  radiusConfigRequest,
  radiusConfigResponse,
} from '@syntra/contracts';
import { describeAdminRoutes } from '../openapi/describe.js';
import { radiusClientParams } from './radius.js';

/** The OpenAPI description of the administration routes in `radius.ts`. */
export const radiusOpenApi = describeAdminRoutes('RADIUS applications', {
  'GET /applications/:id/radius': {
    summary: "Read a RADIUS application's settings and clients",
    params: idParam,
    response: radiusConfigResponse,
  },
  'PUT /applications/:id/radius': {
    summary: "Set a RADIUS application's password rule, authenticator-code step and reply attributes",
    description:
      'A field left out keeps its current value. Reply attributes are Class, Filter-Id, Session-Timeout and Idle-Timeout; Class and Filter-Id can be sent only to members of a group.',
    body: radiusConfigRequest,
    params: idParam,
    response: radiusConfigResponse,
  },
  'POST /applications/:id/radius/clients': {
    summary: 'Add a RADIUS client (NAS) to an application',
    description:
      'The client is identified by its source address, an address or CIDR range. The response carries its 40-character shared secret once. It cannot be read back.',
    body: radiusClientCreateRequest,
    params: idParam,
    response: radiusClientSecretResponse,
    returnedOnce: ['secret'],
    status: 201,
  },
  'POST /applications/:id/radius/clients/:clientId/secret': {
    summary: "Replace a RADIUS client's shared secret",
    description: 'The old secret stops working within 30 seconds. The response carries the new one once.',
    params: radiusClientParams,
    response: radiusClientSecretResponse,
    returnedOnce: ['secret'],
  },
  'DELETE /applications/:id/radius/clients/:clientId': {
    summary: 'Remove a RADIUS client',
    params: radiusClientParams,
    status: 204,
  },
});
