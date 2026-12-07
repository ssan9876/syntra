import { idParam, proxyConfigRequest, proxyConfigResponse } from '@syntra/contracts';
import { describeAdminRoutes } from '../openapi/describe.js';

/** The OpenAPI description of the administration routes in `forward-auth.ts`. */
export const forwardAuthOpenApi = describeAdminRoutes('Proxy applications', {
  'GET /applications/:id/proxy': {
    summary: "Read a Proxy application's forward-auth settings",
    description: 'The proxy secret is never in this answer.',
    params: idParam,
    response: proxyConfigResponse,
  },
  'PUT /applications/:id/proxy': {
    summary: "Set a Proxy application's external URL, identity headers and session length",
    description:
      'The first save makes the proxy secret and returns it in `secret`, once. `rotateSecret: true` replaces it and returns the new one; the proxy must then be given the new secret. A header name left out keeps its value.',
    body: proxyConfigRequest,
    params: idParam,
    response: proxyConfigResponse,
    returnedOnce: ['secret'],
  },
});
