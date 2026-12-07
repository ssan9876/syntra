import { describe, expect, it } from 'vitest';
import { SCIM_BULK_REQUEST_SCHEMA, ScimError } from './resource.js';
import {
  SCIM_BULK_MAX_OPERATIONS,
  parseScimBulkRequest,
  resolveScimBulkOperation,
  scimBulkReferences,
} from './bulk.js';

const ID = '11111111-2222-4333-8444-555555555555';
const bulk = (Operations: unknown[], extra: Record<string, unknown> = {}) => ({
  schemas: [SCIM_BULK_REQUEST_SCHEMA],
  Operations,
  ...extra,
});

const refusal = (body: unknown): ScimError => {
  try {
    parseScimBulkRequest(body);
  } catch (error) {
    if (error instanceof ScimError) return error;
    throw error;
  }
  throw new Error('was accepted');
};

describe('parseScimBulkRequest', () => {
  it('reads each kind of operation', () => {
    const parsed = parseScimBulkRequest(
      bulk(
        [
          { method: 'POST', path: '/Users', bulkId: 'ada', data: { userName: 'ada' } },
          { method: 'patch', path: `/Groups/${ID}`, version: 'W/"abc"', data: { Operations: [] } },
          { method: 'PUT', path: '/Users/bulkId:ada', data: { userName: 'ada2' } },
          { method: 'DELETE', path: `/Users/${ID}` },
        ],
        { failOnErrors: 2 },
      ),
    );

    expect(parsed.failOnErrors).toBe(2);
    expect(parsed.operations).toEqual([
      { method: 'POST', endpoint: 'Users', id: null, bulkId: 'ada', version: null, data: { userName: 'ada' } },
      { method: 'PATCH', endpoint: 'Groups', id: ID, bulkId: null, version: 'W/"abc"', data: { Operations: [] } },
      { method: 'PUT', endpoint: 'Users', id: 'bulkId:ada', bulkId: null, version: null, data: { userName: 'ada2' } },
      { method: 'DELETE', endpoint: 'Users', id: ID, bulkId: null, version: null, data: undefined },
    ]);
  });

  it('runs every operation when failOnErrors is absent', () => {
    expect(
      parseScimBulkRequest(bulk([{ method: 'DELETE', path: `/Users/${ID}` }])).failOnErrors,
    ).toBeNull();
  });

  it('refuses a path that is not a User or a Group, so an operation cannot reach another endpoint', () => {
    for (const path of [
      '/Bulk',
      '/ServiceProviderConfig',
      `/Users/${ID}/../../Bulk`,
      `/Users/${ID}?filter=x`,
      `/users/${ID}`,
      '/Users/not-an-id',
      `https://other.example/scim/v2/Users/${ID}`,
      `/../api/admin/users/${ID}`,
    ]) {
      const error = refusal(bulk([{ method: 'DELETE', path }]));
      expect(error.status, path).toBe(400);
      expect(error.scimType, path).toBe('invalidPath');
    }
    expect(refusal(bulk([{ method: 'POST', path: `/Users/${ID}`, bulkId: 'a', data: {} }])).scimType)
      .toBe('invalidPath');
  });

  it('refuses a method that is not a write', () => {
    expect(refusal(bulk([{ method: 'GET', path: `/Users/${ID}` }])).status).toBe(400);
  });

  it('requires a bulkId on POST, once each', () => {
    expect(refusal(bulk([{ method: 'POST', path: '/Users', data: {} }])).detail).toMatch(/bulkId/);
    expect(
      refusal(
        bulk([
          { method: 'POST', path: '/Users', bulkId: 'a', data: {} },
          { method: 'POST', path: '/Groups', bulkId: 'a', data: {} },
        ]),
      ).detail,
    ).toMatch(/twice/);
  });

  it('requires an object as data, of bounded depth', () => {
    expect(refusal(bulk([{ method: 'PUT', path: `/Users/${ID}` }])).detail).toMatch(/data/);
    let deep: unknown = 'x';
    for (let level = 0; level < 40; level++) deep = [deep];
    expect(
      refusal(bulk([{ method: 'PUT', path: `/Users/${ID}`, data: { deep } }])).detail,
    ).toMatch(/nests deeper/);
  });

  it('answers 413 for more operations than the limit', () => {
    const many = Array.from({ length: SCIM_BULK_MAX_OPERATIONS + 1 }, () => ({
      method: 'DELETE',
      path: `/Users/${ID}`,
    }));
    expect(refusal(bulk(many)).status).toBe(413);
  });

  it('refuses a body without the BulkRequest schema, no operations, or a bad failOnErrors', () => {
    expect(refusal({ Operations: [{ method: 'DELETE', path: `/Users/${ID}` }] }).status).toBe(400);
    expect(refusal(bulk([])).status).toBe(400);
    expect(refusal(bulk([{ method: 'DELETE', path: `/Users/${ID}` }], { failOnErrors: 0 })).status)
      .toBe(400);
    expect(refusal('nope').status).toBe(400);
  });
});

describe('bulkId references', () => {
  const [group] = parseScimBulkRequest(
    bulk([
      {
        method: 'POST',
        path: '/Groups',
        bulkId: 'g',
        data: {
          displayName: 'see bulkId:ada',
          members: [{ value: 'bulkId:ada' }, { value: 'bulkId:bob' }, { value: ID }],
        },
      },
    ]),
  ).operations;

  it('finds every reference in the data, and only whole-string ones', () => {
    expect(scimBulkReferences(group!).sort()).toEqual(['ada', 'bob']);
  });

  it('finds a reference in the path', () => {
    const [patch] = parseScimBulkRequest(
      bulk([{ method: 'PATCH', path: '/Users/bulkId:ada', data: {} }]),
    ).operations;

    expect(scimBulkReferences(patch!)).toEqual(['ada']);
    expect(resolveScimBulkOperation(patch!, new Map([['ada', ID]])).id).toBe(ID);
  });

  it('replaces resolved references and leaves everything else as sent', () => {
    const resolved = resolveScimBulkOperation(group!, new Map([['ada', 'u-ada'], ['bob', 'u-bob']]));

    expect(resolved.data).toEqual({
      displayName: 'see bulkId:ada',
      members: [{ value: 'u-ada' }, { value: 'u-bob' }, { value: ID }],
    });
  });
});
