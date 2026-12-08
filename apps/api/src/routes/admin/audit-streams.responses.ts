import { z } from 'zod';

/**
 * What the routes in `audit-streams.ts` answer, as published in the OpenAPI document.
 *
 * Checked against every real answer in the test suite
 * (`openapi/conformance.ts`): a member a handler returns and a schema here
 * does not name fails the test that made the request.
 */

const uuid = z.string().uuid();
const timestamp = z.string().datetime();

/** `GET /audit-streams`. */
export const getAuditStreamsResponse = z.object({
  streams: z.array(z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    transport: z.enum(['https', 'syslog']),
    format: z.enum(['json', 'splunk-hec', 'cef']),
    url: z.string().nullable(),
    host: z.string().nullable(),
    port: z.number().int().nullable(),
    tls: z.boolean(),
    authHeader: z.string().nullable(),
    hasCredential: z.boolean(),
    actionPrefixes: z.array(z.string()),
    outcome: z.enum(['success', 'failure']).nullable(),
    cursor: z.number().int(),
    behind: z.number().int(),
    status: z.enum(['delivering', 'behind', 'failing', 'paused']),
    lastDeliveredAt: timestamp.nullable(),
    lastError: z.string().nullable(),
    lastErrorAt: timestamp.nullable(),
    consecutiveFailures: z.number().int(),
    nextAttemptAt: timestamp.nullable(),
  })),
});

/** `POST /audit-streams`. */
export const postAuditStreamsResponse = z.object({
  stream: z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    transport: z.enum(['https', 'syslog']),
    format: z.enum(['json', 'splunk-hec', 'cef']),
    url: z.string().nullable(),
    host: z.string().nullable(),
    port: z.number().int().nullable(),
    tls: z.boolean(),
    authHeader: z.string().nullable(),
    hasCredential: z.boolean(),
    actionPrefixes: z.array(z.string()),
    outcome: z.enum(['success', 'failure']).nullable(),
    cursor: z.number().int(),
    behind: z.number().int(),
    status: z.enum(['delivering', 'behind', 'failing', 'paused']),
    lastDeliveredAt: timestamp.nullable(),
    lastError: z.string().nullable(),
    lastErrorAt: timestamp.nullable(),
    consecutiveFailures: z.number().int(),
    nextAttemptAt: timestamp.nullable(),
  }),
});

/** `PUT /audit-streams/:id`. */
export const putAuditStreamsByIdResponse = z.object({
  stream: z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    transport: z.enum(['https', 'syslog']),
    format: z.enum(['json', 'splunk-hec', 'cef']),
    url: z.string().nullable(),
    host: z.string().nullable(),
    port: z.number().int().nullable(),
    tls: z.boolean(),
    authHeader: z.string().nullable(),
    hasCredential: z.boolean(),
    actionPrefixes: z.array(z.string()),
    outcome: z.enum(['success', 'failure']).nullable(),
    cursor: z.number().int(),
    behind: z.number().int(),
    status: z.enum(['delivering', 'behind', 'failing', 'paused']),
    lastDeliveredAt: timestamp.nullable(),
    lastError: z.string().nullable(),
    lastErrorAt: timestamp.nullable(),
    consecutiveFailures: z.number().int(),
    nextAttemptAt: timestamp.nullable(),
  }),
});

/** `GET /audit-streams/:id/deliveries`. */
export const getAuditStreamsByIdDeliveriesResponse = z.object({
  deliveries: z.array(z.object({
    id: uuid,
    at: timestamp,
    kind: z.enum(['batch', 'test']),
    firstSequence: z.number().int().nullable(),
    lastSequence: z.number().int().nullable(),
    count: z.number().int(),
    ok: z.boolean(),
    error: z.string().nullable(),
    durationMs: z.number(),
  })),
});

/** `POST /audit-streams/:id/replay`. */
export const postAuditStreamsByIdReplayResponse = z.object({
  stream: z.object({
    id: uuid,
    name: z.string(),
    enabled: z.boolean(),
    transport: z.enum(['https', 'syslog']),
    format: z.enum(['json', 'splunk-hec', 'cef']),
    url: z.string().nullable(),
    host: z.string().nullable(),
    port: z.number().int().nullable(),
    tls: z.boolean(),
    authHeader: z.string().nullable(),
    hasCredential: z.boolean(),
    actionPrefixes: z.array(z.string()),
    outcome: z.enum(['success', 'failure']).nullable(),
    cursor: z.number().int(),
    behind: z.number().int(),
    status: z.enum(['delivering', 'behind', 'failing', 'paused']),
    lastDeliveredAt: timestamp.nullable(),
    lastError: z.string().nullable(),
    lastErrorAt: timestamp.nullable(),
    consecutiveFailures: z.number().int(),
    nextAttemptAt: timestamp.nullable(),
  }),
});

/** `POST /audit-streams/:id/test`. */
export const postAuditStreamsByIdTestResponse = z.object({
  ok: z.boolean(),
});
