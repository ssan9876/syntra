import { auditSavedViewBody, auditSearchQuery, idParam } from '@syntra/contracts';
import { auditStreamQuery } from './audit.js';
import { describeAdminRoutes } from '../../openapi/describe.js';
import {
  getAuditResponse,
  getAuditViewsResponse,
  getAuditStreamResponse,
  putAuditViewsResponse,
} from './audit.responses.js';

/** The OpenAPI description of the routes in `audit.ts`. See openapi/describe.ts. */
export const auditOpenApi = describeAdminRoutes('Audit', {
  'GET /audit': {
    response: getAuditResponse,
    summary: 'Search audit events, newest first, with the hash-chain verdict',
    description:
      'Every filter is applied on the server. Keyset-paged by sequence number: pass the response\'s `nextBefore` as `before` to read the next (older) page; it is null on the last page. `subject` may be repeated to filter to events done by or to particular records, and `correlation` returns everything one request or job recorded (the `x-correlation-id` of its response). `chainValid` reports whether the tamper-evident hash chain verifies, and `brokenAtSequence` where it does not: the latest stored verification run combined with a re-check of up to 1000 events after the last checkpoint. To export the results, `POST /exports` with kind `audit_log` and the same filters.',
    query: auditSearchQuery,
  },
  'GET /audit/views': {
    response: getAuditViewsResponse,
    summary: 'List your saved audit searches',
  },
  'GET /audit/stream': {
    response: getAuditStreamResponse,
    summary: 'Read audit events oldest first from a cursor, for a SIEM that polls',
    description:
      'Events with a sequence above `after`, in order, in the shape the SIEM streams send. Pass `nextAfter` as `after` on the next call; it stays the same when there is nothing new. Use an API token with `audit.read`. Every event carries `hash` and `prevHash`, so the chain can be checked on the receiving side.',
    query: auditStreamQuery,
  },
  'PUT /audit/views': {
    response: putAuditViewsResponse,
    summary: 'Save an audit search under a name',
    description: 'Filters only, private to the administrator who saves them. Saving an existing name replaces it.',
    body: auditSavedViewBody,
  },
  'DELETE /audit/views/:id': {
    summary: 'Delete one of your saved audit searches',
    params: idParam,
    status: 204,
  },
});
