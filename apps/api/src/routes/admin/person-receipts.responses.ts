import { z } from 'zod';

/**
 * What the routes in `person-receipts.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /persons/:id/provision-receipts`. */
export const getPersonsByIdProvisionReceiptsResponse = z.object({
  receipts: z.array(z.object({
    tenantId: z.string(),
    id: z.string(),
    status: z.string(),
    createdAt: timestamp,
    updatedAt: timestamp,
    message: z.string().nullable(),
    targetSystemId: z.string(),
    personId: z.string(),
    runId: z.string().nullable(),
    requestKey: z.string(),
    targetName: z.string(),
    jobId: z.string().nullable(),
    runIds: z.array(z.string()),
    evidence: z.unknown(),
  })),
});

/** `POST /persons/:id/provision-receipts`. */
export const postPersonsByIdProvisionReceiptsResponse = z.object({
  receipts: z.array(z.object({
    id: uuid,
    tenantId: uuid,
    personId: uuid,
    targetSystemId: uuid,
    requestKey: uuid,
    targetName: z.string(),
    status: z.string(),
    jobId: z.string().nullable(),
    runId: z.string().nullable(),
    runIds: z.array(z.string()),
    evidence: z.unknown(),
    message: z.string().nullable(),
    createdAt: timestamp,
    updatedAt: timestamp,
  })),
});

/** `POST /persons/:id/provision-receipts/:receiptId/retry`. */
export const postPersonsByIdProvisionReceiptsByReceiptIdRetryResponse = z.object({
  message: z.string().nullable(),
  tenantId: z.string(),
  id: z.string(),
  status: z.string(),
  createdAt: timestamp,
  updatedAt: timestamp,
  personId: z.string(),
  targetSystemId: z.string(),
  targetName: z.string(),
  runId: z.string().nullable(),
  jobId: z.string().nullable(),
  requestKey: z.string(),
  runIds: z.array(z.string()),
  evidence: z.unknown(),
});
