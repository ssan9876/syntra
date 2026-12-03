import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { httpTargetConnector } from './connector.js';
import { readRetry } from './client.js';
import { targetConnectorFor } from '../registry.js';

/**
 * A document that sends its credential in the query string, against a real
 * socket that never answers: nothing the connector reports may carry it.
 */
let server: Server | undefined;

beforeEach(() => {
  vi.spyOn(readRetry, 'sleep').mockResolvedValue(undefined);
});

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  server = undefined;
});

const SECRET = 'query-credential-9876';

const silentTarget = async () => {
  server = createServer(() => undefined);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    document: {
      name: 'Query auth',
      version: 1,
      baseUrl: `http://127.0.0.1:${port}/api`,
      allowPrivateAddresses: true,
      timeoutMs: 100,
      auth: { type: 'query' as const, param: 'api_key' },
      account: {
        list: { path: '/users', itemsAt: 'items' },
        anchorAt: 'id',
        fields: {},
        update: { method: 'PATCH' as const, path: '/users/{{anchor}}', body: { a: 1 } },
      },
    },
    bindPassword: SECRET,
  };
};

describe('a query-string credential', () => {
  it('is not in the error of a read that timed out', async () => {
    const config = await silentTarget();
    const failure = await (async () => {
      for await (const record of httpTargetConnector.read(config as never)) void record;
    })().catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/did not answer in time/);
    expect((failure as Error).message).not.toContain(SECRET);
  });

  it('is not in the result of a write that timed out', async () => {
    const config = await silentTarget();
    const result = await targetConnectorFor('httpJson').write(config as never, {
      op: 'update_account',
      actionId: 'a-1',
      anchor: 'u-1',
      attributes: {},
    });
    expect(result).toMatchObject({ ok: false, failure: 'transient' });
    expect(result.message).not.toContain(SECRET);
  });
});
