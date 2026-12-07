import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Turns the administration API's OpenAPI document into `src/generated/api.ts`.
 *
 * Two things come out:
 *
 * - `Operations`: TypeScript types for the operations the CLI calls, by
 *   `operationId` -- path parameters, query, request body and, where the
 *   contract publishes one, the response. A response the document describes
 *   only as "a JSON object" is `JsonObject`; the command that reads it names
 *   the few fields it prints.
 * - `OPERATION_INDEX`: every `/api/admin` operation's method, path and the
 *   extensions the CLI acts on before it sends anything (`x-syntra-token-allowed`,
 *   `x-syntra-held-for-approval`, `x-syntra-paginated`, `x-syntra-permission`).
 *   `syntra api` uses it to say a route is session-only without calling it.
 *
 * A deliberately small JSON Schema to TypeScript converter: the document is
 * produced by `zod-to-json-schema`-style output from this repository, and only
 * the keywords that output uses are handled. Anything else becomes `unknown`.
 */

const here = dirname(fileURLToPath(import.meta.url));
export const API_DOCUMENT_PATH = resolve(here, '../../../../apps/api/openapi.json');
export const GENERATED_PATH = resolve(here, '../generated/api.ts');

/** The operations `Operations` types in full. Add one here, then run `api:generate`. */
export const TYPED_OPERATIONS = [
  'getWhoami',
  'getPersons',
  'getUsers',
  'getGroups',
  'getApplications',
  'getTargets',
  'getSources',
  'getSyncRuns',
  'getSyncRunsById',
  'postSourcesByIdRun',
  'postSyncRunsByIdApply',
  'postSyncRunsByIdCancel',
  'getTargetsByIdRuns',
  'getTargetsByIdRunsByRunId',
  'postTargetsByIdRuns',
  'postTargetsByIdRunsByRunIdApply',
  'postTargetsByIdRunsByRunIdCancel',
  'postTargetsByIdExternalWriteStop',
  'postTargetsByIdExternalWriteResume',
  'getIncidents',
  'getEmployeeWork',
  'getChangeRequests',
  'getChangeRequestsById',
] as const;

type Schema = Record<string, unknown>;

interface Parameter {
  name: string;
  in: 'path' | 'query' | 'header' | 'cookie';
  required?: boolean;
  schema?: Schema;
}

interface Operation {
  operationId?: string;
  summary?: string;
  parameters?: Parameter[];
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { $ref?: string; content?: Record<string, { schema?: Schema }> }>;
  'x-syntra-token-allowed'?: boolean;
  'x-syntra-held-for-approval'?: boolean;
  'x-syntra-paginated'?: boolean;
  'x-syntra-permission'?: string[];
}

interface Document {
  info: { version: string };
  paths: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, Schema> };
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const key = (name: string) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

function literal(value: unknown): string {
  return JSON.stringify(value);
}

/** A JSON Schema as a TypeScript type expression. */
export function schemaToType(schema: unknown, document: Document, depth = 0): string {
  if (!isRecord(schema)) return 'unknown';
  const pad = '  '.repeat(depth + 1);
  const end = '  '.repeat(depth);

  if (typeof schema.$ref === 'string') {
    const name = schema.$ref.replace('#/components/schemas/', '');
    const target = document.components?.schemas?.[name];
    return target ? schemaToType(target, document, depth) : 'unknown';
  }
  if ('const' in schema) return literal(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map(literal).join(' | ') || 'never';
  for (const combinator of ['anyOf', 'oneOf'] as const) {
    const options = schema[combinator];
    if (Array.isArray(options)) {
      const parts = [...new Set(options.map((option) => schemaToType(option, document, depth)))];
      return parts.map((part) => (/^[\w."[\]<>, ]+$/.test(part) && !part.includes(' | ') ? part : `(${part})`)).join(' | ');
    }
  }
  if (Array.isArray(schema.allOf)) {
    return schema.allOf.map((part) => `(${schemaToType(part, document, depth)})`).join(' & ');
  }

  const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
  if (types.length > 1) {
    return types.map((type) => schemaToType({ ...schema, type }, document, depth)).join(' | ');
  }
  switch (types[0]) {
    case 'string':
      return 'string';
    case 'integer':
    case 'number':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'null':
      return 'null';
    case 'array': {
      const item = schemaToType(schema.items, document, depth);
      return /^[\w.]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
    }
    case 'object':
    case undefined: {
      const properties = isRecord(schema.properties) ? schema.properties : null;
      if (!properties || Object.keys(properties).length === 0) {
        if (types[0] === undefined) return 'unknown';
        return schema.additionalProperties === false ? 'Record<string, never>' : 'JsonObject';
      }
      const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
      const lines = Object.entries(properties).map(
        ([name, property]) =>
          `${pad}${key(name)}${required.has(name) ? '' : '?'}: ${schemaToType(property, document, depth + 1)};`,
      );
      return `{\n${lines.join('\n')}\n${end}}`;
    }
    default:
      return 'unknown';
  }
}

function parametersType(parameters: Parameter[], where: 'path' | 'query', document: Document, depth: number): string {
  const own = parameters.filter((parameter) => parameter.in === where);
  if (own.length === 0) return 'Record<string, never>';
  const pad = '  '.repeat(depth + 1);
  const lines = own.map(
    (parameter) =>
      `${pad}${key(parameter.name)}${parameter.required ? '' : '?'}: ${schemaToType(parameter.schema, document, depth + 1)};`,
  );
  return `{\n${lines.join('\n')}\n${'  '.repeat(depth)}}`;
}

function successResponse(operation: Operation): { status: string; schema: Schema | null } {
  const entry = Object.entries(operation.responses ?? {}).find(([status]) => /^2\d\d$/.test(status) && status !== '202')
    ?? Object.entries(operation.responses ?? {}).find(([status]) => /^2\d\d$/.test(status));
  if (!entry) return { status: '200', schema: null };
  const [status, response] = entry;
  const schema = response.content?.['application/json']?.schema;
  return { status, schema: isRecord(schema) ? schema : null };
}

export function renderApiModule(raw: unknown): string {
  if (!isRecord(raw) || !isRecord(raw.paths) || !isRecord(raw.info)) {
    throw new Error('apps/api/openapi.json is not an OpenAPI document.');
  }
  const document = raw as unknown as Document;

  const found = new Map<string, { method: string; path: string; operation: Operation }>();
  const index: string[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of METHODS) {
      const operation = item[method];
      if (!operation?.operationId) continue;
      found.set(operation.operationId, { method: method.toUpperCase(), path, operation });
      if (!path.startsWith('/api/admin/')) continue;
      index.push(
        `  { operationId: ${literal(operation.operationId)}, method: ${literal(method.toUpperCase())}, path: ${literal(path)}, ` +
          `tokenAllowed: ${operation['x-syntra-token-allowed'] !== false}, ` +
          `heldForApproval: ${operation['x-syntra-held-for-approval'] === true}, ` +
          `paginated: ${operation['x-syntra-paginated'] === true}, ` +
          `permissions: ${literal(operation['x-syntra-permission'] ?? [])} },`,
      );
    }
  }

  const typed: string[] = [];
  for (const operationId of TYPED_OPERATIONS) {
    const entry = found.get(operationId);
    if (!entry) throw new Error(`Operation ${operationId} is not in apps/api/openapi.json.`);
    const { method, path, operation } = entry;
    const parameters = operation.parameters ?? [];
    const body = operation.requestBody?.content?.['application/json']?.schema;
    const success = successResponse(operation);
    typed.push(
      [
        `  /** ${(operation.summary ?? operationId).replace(/\*\//g, '*\\/')} */`,
        `  ${operationId}: {`,
        `    method: ${literal(method)};`,
        `    path: ${literal(path)};`,
        `    pathParams: ${parametersType(parameters, 'path', document, 2)};`,
        `    query: ${parametersType(parameters, 'query', document, 2)};`,
        `    body: ${body ? schemaToType(body, document, 2) : 'never'};`,
        `    response: ${
          success.status === '204'
            ? 'null'
            : success.schema && Object.keys(success.schema).length > 0
              ? schemaToType(success.schema, document, 2)
              // Published as "a JSON object", with no schema yet.
              : 'JsonObject'
        };`,
        `  };`,
      ].join('\n'),
    );
  }

  return [
    '// Generated by `pnpm --filter @syntra/cli api:generate` from apps/api/openapi.json.',
    '// Do not edit by hand: src/openapi/render.test.ts fails when this file is stale.',
    '',
    `/** The \`info.version\` of the API contract this file was generated from. */`,
    `export const API_CONTRACT_VERSION = ${literal(document.info.version)};`,
    '',
    'export type JsonObject = Record<string, unknown>;',
    '',
    'export interface Operations {',
    typed.join('\n'),
    '}',
    '',
    'export type OperationId = keyof Operations;',
    '',
    'export interface OperationIndexEntry {',
    '  operationId: string;',
    '  method: string;',
    '  path: string;',
    '  /** `x-syntra-token-allowed`: false where every API token is refused. */',
    '  tokenAllowed: boolean;',
    '  /** `x-syntra-held-for-approval`: the write can be held by Change control. */',
    '  heldForApproval: boolean;',
    '  /** `x-syntra-paginated`: takes `page` and `pageSize`. */',
    '  paginated: boolean;',
    '  /** `x-syntra-permission`: every one is required. */',
    '  permissions: readonly string[];',
    '}',
    '',
    '/** Every `/api/admin` operation in the contract. */',
    'export const OPERATION_INDEX: readonly OperationIndexEntry[] = [',
    ...index,
    '];',
    '',
    '/** Method and path of each typed operation. */',
    'export const OPERATIONS: { readonly [K in OperationId]: { method: Operations[K][\'method\']; path: Operations[K][\'path\'] } } = {',
    ...TYPED_OPERATIONS.map((operationId) => {
      const { method, path } = found.get(operationId)!;
      return `  ${operationId}: { method: ${literal(method)}, path: ${literal(path)} },`;
    }),
    '};',
    '',
  ].join('\n');
}
