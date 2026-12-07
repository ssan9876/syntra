import type { FastifyReply, FastifyRequest } from 'fastify';
import { ScimError, projectScimResource, scimVersionMatches } from '@syntra/core';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `id` could be a resource id at all. */
export const isResourceId = (id: string): boolean => UUID.test(id);

/**
 * An id that is not a UUID is nobody's id: 404, before it reaches a `uuid`
 * column the database would refuse to compare it with.
 */
export function assertResourceId(id: string, kind: 'user' | 'group'): void {
  if (!isResourceId(id)) throw new ScimError(404, null, `No ${kind} with id ${id}`);
}

function header(request: FastifyRequest, name: 'if-match' | 'if-none-match'): string | null {
  const value = request.headers[name];
  const text = Array.isArray(value) ? value.join(',') : value;
  return text === undefined || text.trim() === '' ? null : text;
}

/**
 * `If-Match` on a write (RFC 7644 §3.14): 412 unless the header names the
 * version the resource has NOW.
 *
 * Called inside the write's transaction, after the row is locked, so the
 * version compared is the version written over. A request with no `If-Match`
 * is unconditional, as it always was.
 */
export function assertIfMatch(request: FastifyRequest, version: string): void {
  const wanted = header(request, 'if-match');
  if (wanted !== null && !scimVersionMatches(wanted, version)) {
    throw new ScimError(
      412,
      null,
      `The resource has changed. If-Match was ${wanted}; the current version is ${version}.`,
    );
  }
}

/**
 * Sends one resource with its `ETag`, or `304` when a GET's `If-None-Match`
 * already names that version. Honours `attributes` and `excludedAttributes`.
 */
export function sendResource(
  request: FastifyRequest,
  reply: FastifyReply,
  resource: Record<string, unknown>,
  status = 200,
) {
  const version = (resource.meta as { version?: string } | undefined)?.version;
  if (version !== undefined) reply.header('etag', version);

  if (request.method === 'GET' && version !== undefined) {
    const known = header(request, 'if-none-match');
    if (known !== null && scimVersionMatches(known, version)) return reply.code(304).send();
  }

  const query = (request.query ?? {}) as Record<string, string | undefined>;
  return reply
    .code(status)
    .type('application/scim+json')
    .send(projectScimResource(resource, query.attributes, query.excludedAttributes));
}
