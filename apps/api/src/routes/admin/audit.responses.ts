import { z } from 'zod';

/**
 * What the routes in `audit.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /audit`. */
export const getAuditResponse = z.object({
  events: z.array(z.object({
    id: uuid,
    sequence: z.number().int(),
    occurredAt: timestamp,
    actorUserId: uuid.nullable(),
    action: z.string(),
    targetType: z.string(),
    targetId: uuid.nullable(),
    outcome: z.string(),
    sourceIp: z.string().nullable(),
    payload: z.unknown(),
    prevHash: z.string(),
    hash: z.string(),
  })),
  nextBefore: z.number().int().nullable(),
  chainValid: z.boolean(),
  brokenAtSequence: z.number().int().optional(),
});

/** `GET /audit/views`. */
export const getAuditViewsResponse = z.object({
  views: z.array(z.object({
    id: uuid,
    name: z.string(),
    filters: z.unknown(),
    updatedAt: timestamp,
  })),
});

/** `GET /audit/stream`. */
export const getAuditStreamResponse = z.object({
  events: z.array(z.object({
    id: uuid,
    tenant: z.string(),
    sequence: z.number().int(),
    occurredAt: timestamp,
    action: z.string(),
    outcome: z.string(),
    actorUserId: uuid.nullable(),
    targetType: z.string(),
    targetId: uuid.nullable(),
    sourceIp: z.string().nullable(),
    correlationId: z.string().nullable(),
    payload: z.unknown(),
    hash: z.string(),
    prevHash: z.string(),
  })),
  nextAfter: z.number().int(),
});

/** `PUT /audit/views`. */
export const putAuditViewsResponse = z.object({
  view: z.object({
    id: uuid,
    name: z.string(),
    filters: z.unknown(),
    updatedAt: timestamp,
  }),
});
