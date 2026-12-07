import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readRetry } from '../../http/client.js';
import { setOutboundDemoMode } from '../../net/demo.js';
import { httpJsonSourceConnector } from './connector.js';
import { httpJsonSourceConfigSchema } from './document.js';

/**
 * The source through the real `guardedFetch`, against a real socket: what the
 * guard refuses, and what a failed connection says about a credential sent in
 * the query string.
 */
let server: Server | undefined;

beforeEach(() => {
  vi.spyOn(readRetry, 'sleep').mockResolvedValue(undefined);
});

afterEach(async () => {
  setOutboundDemoMode(false);
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  server = undefined;
});

const SECRET = 'query-credential-9876';

const listen = async (handler: Parameters<typeof createServer>[1]) => {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
};

const config = (port: number, over: Record<string, unknown> = {}) => ({
  ...httpJsonSourceConfigSchema.parse({
    document: {
      name: 'Query auth',
      version: 1,
      baseUrl: `http://127.0.0.1:${port}/api`,
      allowPrivateAddresses: true,
      timeoutMs: 100,
      auth: { type: 'query', param: 'api_key' },
      people: { list: { path: '/people', itemsAt: 'items' }, columns: { id: 'id' } },
      ...over,
    },
  }),
  credential: SECRET,
});

const readAll = async (cfg: ReturnType<typeof config>) => {
  const out = [];
  for await (const record of httpJsonSourceConnector.read(cfg)) out.push(record);
  return out;
};

describe('the httpJson person source over a real socket', () => {
  it('reads people, with the credential in the query string', async () => {
    let asked = '';
    const port = await listen((request, response) => {
      asked = request.url ?? '';
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ items: [{ id: 1 }, { id: 2 }] }));
    });
    const records = await readAll(config(port));
    expect(records.map((record) => record.fields.id)).toEqual(['1', '2']);
    expect(asked).toBe(`/api/people?api_key=${SECRET}`);
  });

  it('keeps a query-string credential out of the error of a read that timed out', async () => {
    const port = await listen(() => undefined);
    const failure = await readAll(config(port)).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/did not answer in time/);
    expect((failure as Error).message).not.toContain(SECRET);
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure))).not.toContain(SECRET);
  });

  it('keeps it out of a failed connection test', async () => {
    const port = await listen(() => undefined);
    const result = await httpJsonSourceConnector.test(config(port));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/did not answer in time/);
    expect(result.message).not.toContain(SECRET);
  });

  it('keeps it out of a refused redirect', async () => {
    const port = await listen((request, response) => {
      response.statusCode = 302;
      response.setHeader('location', `http://127.0.0.1:1${request.url ?? ''}`);
      response.end();
    });
    const result = await httpJsonSourceConnector.test(config(port));
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/redirect/);
    expect(result.message).not.toContain(SECRET);
  });

  it('keeps a header credential the HTTP layer refuses out of the message, the stack and the cause', async () => {
    const port = await listen((_request, response) => response.end('{"items":[]}'));
    // A line break inside a header value is refused before anything is sent,
    // by an error that quotes the value.
    const pasted = 'header-secret-1234\nheader-secret-5678';
    const cfg = {
      ...config(port, { auth: { type: 'header', header: 'X-Api-Key', prefix: '' } }),
      credential: pasted,
    };
    const failure = await readAll(cfg).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(Error);
    const everything = JSON.stringify(failure, Object.getOwnPropertyNames(failure)) + String((failure as Error).stack);
    expect(everything).not.toContain('header-secret');
    expect((failure as Error).cause).toBeUndefined();
    const result = await httpJsonSourceConnector.test(cfg);
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain('header-secret');
  });

  it('refuses a private address unless the document allows it', async () => {
    let requests = 0;
    const port = await listen((_request, response) => {
      requests += 1;
      response.end('{"items":[]}');
    });
    const result = await httpJsonSourceConnector.test(config(port, { allowPrivateAddresses: false }));
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain(SECRET);
    expect(requests).toBe(0);
  });

  it('makes no request in demo mode', async () => {
    let requests = 0;
    const port = await listen((_request, response) => {
      requests += 1;
      response.end('{"items":[]}');
    });
    setOutboundDemoMode(true);
    const result = await httpJsonSourceConnector.test(config(port));
    expect(result).toEqual({
      ok: false,
      message: 'Connection to 127.0.0.1 refused: outbound connections are off in this demo.',
    });
    await expect(readAll(config(port))).rejects.toThrow(/off in this demo/);
    expect(requests).toBe(0);
  });
});
