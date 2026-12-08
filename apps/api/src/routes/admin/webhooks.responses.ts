import { z } from 'zod';

/**
 * What the routes in `webhooks.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

/** `POST /webhooks/:id/deliveries/:deliveryId/retry`. */
export const postWebhooksByIdDeliveriesByDeliveryIdRetryResponse = z.object({
  ok: z.boolean(),
});
