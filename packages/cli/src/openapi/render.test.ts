import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findOperation } from '../client.js';
import { OPERATION_INDEX } from '../generated/api.js';
import { API_DOCUMENT_PATH, GENERATED_PATH, renderApiModule, schemaToType } from './render.js';

describe('the generated API types', () => {
  it('match the committed OpenAPI document; run pnpm --filter @syntra/cli api:generate if not', () => {
    const document = JSON.parse(readFileSync(API_DOCUMENT_PATH, 'utf8'));
    expect(readFileSync(GENERATED_PATH, 'utf8').replace(/\r\n/g, '\n')).toBe(renderApiModule(document));
  });

  it('carry the token and change-control extensions of every admin operation', () => {
    expect(findOperation('POST', '/api/admin/backups')).toMatchObject({ tokenAllowed: false });
    expect(findOperation('POST', '/api/admin/webhooks')).toMatchObject({ tokenAllowed: true, heldForApproval: true });
    expect(findOperation('GET', '/api/admin/persons')).toMatchObject({ paginated: true, permissions: ['identity.read'] });
    // A static segment wins over a parameter.
    expect(findOperation('GET', '/api/admin/sources/mapping-defaults')?.operationId).toBe('getSourcesMappingDefaults');
    expect(findOperation('GET', '/api/admin/sources/0e514d5c-1111-4111-8111-111111111111')?.operationId).toBe('getSourcesById');
    expect(OPERATION_INDEX.every((entry) => entry.path.startsWith('/api/admin/'))).toBe(true);
  });
});

describe('schemaToType', () => {
  const document = { info: { version: '1' }, paths: {}, components: { schemas: { Named: { type: 'string' } } } };
  const type = (schema: unknown) => schemaToType(schema, document);

  it('covers the keywords the contract uses', () => {
    expect(type({ type: 'string', enum: ['a', 'b'] })).toBe('"a" | "b"');
    expect(type({ const: 'pending_approval' })).toBe('"pending_approval"');
    expect(type({ type: ['string', 'null'] })).toBe('string | null');
    expect(type({ anyOf: [{ type: 'string' }, { type: 'null' }] })).toBe('string | null');
    expect(type({ type: 'array', items: { type: 'integer' } })).toBe('number[]');
    expect(type({ $ref: '#/components/schemas/Named' })).toBe('string');
    expect(type({ type: 'object' })).toBe('JsonObject');
    expect(type({ type: 'object', properties: {}, additionalProperties: false })).toBe('Record<string, never>');
    expect(type({ type: 'object', required: ['a'], properties: { a: { type: 'boolean' }, 'b-c': { type: 'number' } } })).toBe(
      '{\n  a: boolean;\n  "b-c"?: number;\n}',
    );
    expect(type({})).toBe('unknown');
  });
});
