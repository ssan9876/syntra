import { idParam, webhookCreateRequest, webhookDeliveryListResponse, webhookEndpointResponse, webhookListResponse, webhookSecretResponse, webhookUpdateRequest } from '@syntra/contracts';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  postWebhooksByIdDeliveriesByDeliveryIdRetryResponse,
} from './webhooks.responses.js';

/** Set by the server; the delivery counts change as deliveries are made. */
const ENDPOINT_READ_ONLY = ['id', 'createdAt', 'updatedAt', 'pending', 'failing', 'lastFailureAt'];

/** The OpenAPI description of the routes in `webhooks.ts`. See openapi/describe.ts. */
export const webhooksOpenApi = describeAdminRoutes('Webhooks', {
  'GET /webhooks': {
    summary: 'List webhook endpoints with their delivery health',
    response: webhookListResponse,
  },
  'GET /webhooks/:id': {
    summary: 'Get a webhook endpoint with its delivery health',
    description: 'Never the signing secret.',
    params: idParam,
    response: webhookEndpointResponse,
    readOnly: ENDPOINT_READ_ONLY,
  },
  'POST /webhooks': {
    summary: 'Create a webhook endpoint',
    description: 'The response carries the signing secret. It is shown once and cannot be read back. Where the tenant holds this change class for a second administrator (Change control), the change is not applied: the answer is `202` with the stored change request, given a reason in the `X-Syntra-Change-Reason` header, or `409 change-approval-required` without one. On approval the secret goes to the approver. A `name` another endpoint already has is refused with `409 name-taken`.',
    body: webhookCreateRequest,
    response: webhookSecretResponse,
    readOnly: ENDPOINT_READ_ONLY.map((field) => `endpoint.${field}`),
    returnedOnce: ['secret'],
    heldForApproval: true,
    status: 201,
  },
  'PUT /webhooks/:id': {
    summary: 'Update a webhook endpoint',
    description: 'Where the tenant holds this change class for a second administrator (Change control), the change is not applied: the answer is `202` with the stored change request, given a reason in the `X-Syntra-Change-Reason` header, or `409 change-approval-required` without one. A `name` another endpoint already has is refused with `409 name-taken`.',
    body: webhookUpdateRequest,
    params: idParam,
    response: webhookEndpointResponse,
    readOnly: ENDPOINT_READ_ONLY,
    heldForApproval: true,
  },
  'POST /webhooks/:id/secret': {
    summary: 'Rotate a webhook endpoint\'s signing secret',
    description: 'The response carries the new secret, shown once.',
    params: idParam,
    response: webhookSecretResponse,
    readOnly: ENDPOINT_READ_ONLY.map((field) => `endpoint.${field}`),
    returnedOnce: ['secret'],
  },
  'DELETE /webhooks/:id': { summary: 'Delete a webhook endpoint', params: idParam, status: 204 },
  'GET /webhooks/:id/deliveries': {
    summary: 'List recent deliveries to a webhook endpoint',
    response: webhookDeliveryListResponse,
  },
  'POST /webhooks/:id/deliveries/:deliveryId/retry': { summary: 'Retry a failed webhook delivery', response: postWebhooksByIdDeliveriesByDeliveryIdRetryResponse },
});
