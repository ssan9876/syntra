import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  SCIM_BULK_MAX_PAYLOAD_SIZE,
  SCIM_BULK_RESPONSE_SCHEMA,
  SCIM_ERROR_SCHEMA,
  parseScimBulkRequest,
  resolveScimBulkOperation,
  scimBulkReferences,
  type ScimBulkOperation,
} from '@syntra/core';
import { requirePermission } from '../../plugins/require-permission.js';
import { scimBaseUrl } from './index.js';

/**
 * Headers of the bulk request that describe ITS body or ITS conditions, and
 * so must not be copied onto an operation. Everything else is: the token, the
 * Host that names the tenant, and whatever a trusted proxy added.
 */
const NOT_FORWARDED = new Set([
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'expect',
  'if-match',
  'if-none-match',
  'accept-encoding',
]);

interface OperationResult {
  method: string;
  bulkId?: string;
  version?: string;
  location?: string;
  status: string;
  response?: unknown;
}

const failure = (status: number, scimType: string, detail: string) => ({
  schemas: [SCIM_ERROR_SCHEMA],
  status: String(status),
  scimType,
  detail,
});

/**
 * `POST /Bulk` (RFC 7644 §3.7).
 *
 * EACH OPERATION IS THE SINGLE REQUEST IT DESCRIBES, sent through this
 * server's own router with the caller's token. Nothing about a write is
 * reimplemented here: the bearer check, the permission, the rate limit, the
 * ownership rule, validation, the transaction and the audit event are the
 * route's own, because it IS the route that runs. A bulk request can do
 * nothing its token could not do one request at a time, and leaves the same
 * audit trail as if it had.
 *
 * It follows that a bulk request is NOT atomic, which is what the RFC
 * specifies: each operation commits or fails alone, and the response says
 * which.
 */
export async function registerScimBulkRoute(app: FastifyInstance): Promise<void> {
  const prefix = app.prefix;

  async function run(request: FastifyRequest, operation: ScimBulkOperation, base: string) {
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined || NOT_FORWARDED.has(name)) continue;
      headers[name] = Array.isArray(value) ? value.join(', ') : value;
    }
    if (operation.method !== 'DELETE') headers['content-type'] = 'application/scim+json';
    if (operation.version !== null) headers['if-match'] = operation.version;

    const path = `/${operation.endpoint}${operation.id === null ? '' : `/${operation.id}`}`;
    const response = await app.inject({
      method: operation.method,
      url: `${prefix}${path}`,
      headers,
      // The address the bulk request came from, so the rate limit and the
      // audit event of each operation name the real caller.
      ...(request.socket.remoteAddress === undefined
        ? {}
        : { remoteAddress: request.socket.remoteAddress }),
      ...(operation.method === 'DELETE' ? {} : { payload: JSON.stringify(operation.data) }),
    });

    const result: OperationResult = {
      method: operation.method,
      ...(operation.bulkId === null ? {} : { bulkId: operation.bulkId }),
      status: String(response.statusCode),
    };
    const etag = response.headers.etag;
    if (typeof etag === 'string') result.version = etag;

    let createdId: string | null = null;
    if (response.statusCode >= 400) {
      try {
        result.response = response.json();
      } catch {
        result.response = failure(response.statusCode, 'invalidValue', 'The operation failed');
      }
    } else if (operation.method === 'POST') {
      const location = response.headers.location;
      if (typeof location === 'string') result.location = location;
      createdId = (response.json() as { id?: string }).id ?? null;
    } else {
      result.location = `${base}${path}`;
    }
    return { result, createdId, failed: response.statusCode >= 400 };
  }

  app.post(
    '/Bulk',
    {
      bodyLimit: SCIM_BULK_MAX_PAYLOAD_SIZE,
      // Every bulk method is a write. Each operation is authorised again, as
      // itself, when it runs.
      preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE),
    },
    async (request, reply) => {
      const bulk = parseScimBulkRequest(request.body);
      const base = scimBaseUrl(request);

      const defined = new Set(
        bulk.operations.flatMap((operation) =>
          operation.method === 'POST' && operation.bulkId !== null ? [operation.bulkId] : [],
        ),
      );
      const resolved = new Map<string, string>();
      const failedIds = new Set<string>();
      const results = new Array<OperationResult | undefined>(bulk.operations.length);
      let errors = 0;
      const stopped = () => bulk.failOnErrors !== null && errors >= bulk.failOnErrors;

      const refuse = (index: number, status: number, detail: string) => {
        const operation = bulk.operations[index]!;
        results[index] = {
          method: operation.method,
          ...(operation.bulkId === null ? {} : { bulkId: operation.bulkId }),
          status: String(status),
          response: failure(status, 'invalidValue', detail),
        };
        if (operation.method === 'POST' && operation.bulkId !== null) {
          failedIds.add(operation.bulkId);
        }
        errors++;
      };

      // In order. An operation that refers to a bulkId created LATER in the
      // request waits for it, as the RFC's own example needs (a group listed
      // before the member it names); the passes repeat until one makes no
      // progress.
      let pending = bulk.operations.map((_, index) => index);
      let progressed = true;
      while (pending.length > 0 && progressed && !stopped()) {
        progressed = false;
        const waiting: number[] = [];
        for (const index of pending) {
          if (stopped()) break;
          const operation = bulk.operations[index]!;
          const references = scimBulkReferences(operation);

          const unknown = references.find((reference) => !defined.has(reference));
          if (unknown !== undefined) {
            refuse(index, 400, `bulkId '${unknown}' is not created by this request.`);
            progressed = true;
            continue;
          }
          const broken = references.find((reference) => failedIds.has(reference));
          if (broken !== undefined) {
            refuse(index, 409, `bulkId '${broken}' was not created.`);
            progressed = true;
            continue;
          }
          if (references.some((reference) => !resolved.has(reference))) {
            waiting.push(index);
            continue;
          }

          const outcome = await run(request, resolveScimBulkOperation(operation, resolved), base);
          results[index] = outcome.result;
          progressed = true;
          if (outcome.failed) {
            errors++;
            if (operation.method === 'POST' && operation.bulkId !== null) {
              failedIds.add(operation.bulkId);
            }
          } else if (operation.bulkId !== null && outcome.createdId !== null) {
            resolved.set(operation.bulkId, outcome.createdId);
          }
        }
        pending = waiting;
      }

      // What is left refers to itself in a circle, and nothing can run first.
      if (!stopped()) {
        for (const index of pending) {
          const circular = scimBulkReferences(bulk.operations[index]!).filter(
            (reference) => !resolved.has(reference),
          );
          refuse(index, 409, `Circular bulkId reference: ${circular.map((id) => `'${id}'`).join(', ')}.`);
          if (stopped()) break;
        }
      }

      request.log.info(
        {
          tenantId: request.tenantId,
          operations: bulk.operations.length,
          processed: results.filter((result) => result !== undefined).length,
          errors,
        },
        'SCIM bulk request processed',
      );

      return reply
        .code(200)
        .type('application/scim+json')
        .send({
          schemas: [SCIM_BULK_RESPONSE_SCHEMA],
          // Only what ran. With `failOnErrors` reached, the rest was not
          // attempted and is not listed.
          Operations: results.filter((result) => result !== undefined),
        });
    },
  );
}
