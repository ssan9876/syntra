import { SCIM_BULK_REQUEST_SCHEMA, ScimError } from './resource.js';

/**
 * A `/Bulk` request (RFC 7644 §3.7), read and checked before anything runs.
 *
 * This file decides only what a well-formed bulk request IS. It carries out
 * nothing: each operation is dispatched by the route as the single request it
 * describes, so that authorisation, ownership, validation and audit are the
 * ones that request has, by construction rather than by imitation.
 */

/** Most operations in one bulk request. Published in ServiceProviderConfig. */
export const SCIM_BULK_MAX_OPERATIONS = 100;
/** Largest bulk request body, in bytes. Published in ServiceProviderConfig. */
export const SCIM_BULK_MAX_PAYLOAD_SIZE = 1_048_576;
/** Deepest nesting of an operation's `data`. */
const DATA_MAX_DEPTH = 16;

export type ScimBulkMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ScimBulkOperation {
  method: ScimBulkMethod;
  /** `Users` or `Groups`: the only endpoints a bulk operation may address. */
  endpoint: 'Users' | 'Groups';
  /** The resource id, or a `bulkId:<x>` reference; null for POST. */
  id: string | null;
  bulkId: string | null;
  /** The ETag to send as `If-Match`, or null. */
  version: string | null;
  data: unknown;
}

export interface ScimBulkRequest {
  /** Stop after this many failed operations; null runs them all. */
  failOnErrors: number | null;
  operations: ScimBulkOperation[];
}

const METHODS: readonly ScimBulkMethod[] = ['POST', 'PUT', 'PATCH', 'DELETE'];
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const BULK_ID = '[A-Za-z0-9._~-]{1,64}';
const COLLECTION = /^\/(Users|Groups)$/;
const RESOURCE = new RegExp(`^/(Users|Groups)/(${UUID}|bulkId:${BULK_ID})$`);
const REFERENCE = new RegExp(`^bulkId:(${BULK_ID})$`);

const refuse = (detail: string, scimType = 'invalidSyntax') => new ScimError(400, scimType, detail);

function assertDepth(value: unknown, depth: number, index: number): void {
  if (typeof value !== 'object' || value === null) return;
  if (depth > DATA_MAX_DEPTH) {
    throw refuse(`Operation ${index + 1}: data nests deeper than ${DATA_MAX_DEPTH} levels`);
  }
  for (const child of Array.isArray(value) ? value : Object.values(value)) {
    assertDepth(child, depth + 1, index);
  }
}

/**
 * The request, or a refusal of ALL of it.
 *
 * A malformed operation refuses the whole request before any operation runs:
 * a client that built one operation wrongly should not find out after the
 * other ninety-nine have been applied.
 */
export function parseScimBulkRequest(body: unknown): ScimBulkRequest {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw refuse('The request body is not an object');
  }
  const source = body as Record<string, unknown>;

  if (!Array.isArray(source.schemas) || !source.schemas.includes(SCIM_BULK_REQUEST_SCHEMA)) {
    throw refuse(`schemas must include ${SCIM_BULK_REQUEST_SCHEMA}`);
  }

  let failOnErrors: number | null = null;
  if (source.failOnErrors !== undefined && source.failOnErrors !== null) {
    if (!Number.isInteger(source.failOnErrors) || (source.failOnErrors as number) < 1) {
      throw refuse('failOnErrors must be an integer of 1 or more', 'invalidValue');
    }
    failOnErrors = source.failOnErrors as number;
  }

  if (!Array.isArray(source.Operations) || source.Operations.length === 0) {
    throw refuse('Operations must be a non-empty array', 'invalidValue');
  }
  if (source.Operations.length > SCIM_BULK_MAX_OPERATIONS) {
    // 413, as RFC 7644 §3.7.4 asks for a request over `maxOperations`.
    throw new ScimError(
      413,
      null,
      `The request has ${source.Operations.length} operations. The limit is ${SCIM_BULK_MAX_OPERATIONS}.`,
    );
  }

  const seen = new Set<string>();
  const operations = source.Operations.map((raw: unknown, index): ScimBulkOperation => {
    const at = `Operation ${index + 1}`;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw refuse(`${at} is not an object`);
    }
    const entry = raw as Record<string, unknown>;

    const method = typeof entry.method === 'string' ? entry.method.toUpperCase() : '';
    if (!METHODS.includes(method as ScimBulkMethod)) {
      throw refuse(`${at}: method must be POST, PUT, PATCH or DELETE`);
    }

    if (typeof entry.path !== 'string') throw refuse(`${at}: path is required`);
    let endpoint: 'Users' | 'Groups';
    let id: string | null = null;
    if (method === 'POST') {
      const match = COLLECTION.exec(entry.path);
      if (match === null) throw refuse(`${at}: a POST path is /Users or /Groups`, 'invalidPath');
      endpoint = match[1] as 'Users' | 'Groups';
    } else {
      const match = RESOURCE.exec(entry.path);
      if (match === null) {
        throw refuse(`${at}: the path must be /Users/<id> or /Groups/<id>`, 'invalidPath');
      }
      endpoint = match[1] as 'Users' | 'Groups';
      id = match[2]!;
    }

    let bulkId: string | null = null;
    if (entry.bulkId !== undefined && entry.bulkId !== null) {
      if (typeof entry.bulkId !== 'string' || !new RegExp(`^${BULK_ID}$`).test(entry.bulkId)) {
        throw refuse(`${at}: bulkId must be 1 to 64 letters, digits, '.', '_', '~' or '-'`, 'invalidValue');
      }
      bulkId = entry.bulkId;
    }
    if (method === 'POST') {
      if (bulkId === null) throw refuse(`${at}: a POST needs a bulkId`, 'invalidValue');
      if (seen.has(bulkId)) throw refuse(`${at}: bulkId '${bulkId}' is used twice`, 'invalidValue');
      seen.add(bulkId);
    }

    if (entry.version !== undefined && entry.version !== null && typeof entry.version !== 'string') {
      throw refuse(`${at}: version must be a string`, 'invalidValue');
    }

    if (method !== 'DELETE') {
      if (typeof entry.data !== 'object' || entry.data === null || Array.isArray(entry.data)) {
        throw refuse(`${at}: data must be an object`, 'invalidValue');
      }
      assertDepth(entry.data, 1, index);
    }

    return {
      method: method as ScimBulkMethod,
      endpoint,
      id,
      bulkId,
      version: typeof entry.version === 'string' ? entry.version : null,
      data: method === 'DELETE' ? undefined : entry.data,
    };
  });

  return { failOnErrors, operations };
}

function collect(value: unknown, into: Set<string>): void {
  if (typeof value === 'string') {
    const match = REFERENCE.exec(value);
    if (match !== null) into.add(match[1]!);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const child of Array.isArray(value) ? value : Object.values(value)) collect(child, into);
}

/** Every bulkId an operation refers to, in its path or anywhere in its data. */
export function scimBulkReferences(operation: ScimBulkOperation): string[] {
  const found = new Set<string>();
  if (operation.id !== null) collect(operation.id, found);
  collect(operation.data, found);
  return [...found];
}

function substitute(value: unknown, resolved: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') {
    const match = REFERENCE.exec(value);
    return match === null ? value : (resolved.get(match[1]!) ?? value);
  }
  if (Array.isArray(value)) return value.map((child) => substitute(child, resolved));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, substitute(child, resolved)]),
    );
  }
  return value;
}

/**
 * The operation with each `bulkId:<x>` replaced by the id that operation `x`
 * created. Only a string that is EXACTLY a reference is replaced; a display
 * name that happens to contain the text is left alone.
 */
export function resolveScimBulkOperation(
  operation: ScimBulkOperation,
  resolved: ReadonlyMap<string, string>,
): ScimBulkOperation {
  return {
    ...operation,
    id: operation.id === null ? null : (substitute(operation.id, resolved) as string),
    data: substitute(operation.data, resolved),
  };
}
