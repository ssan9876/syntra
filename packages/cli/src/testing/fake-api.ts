import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for the administration API on 127.0.0.1, for the CLI's tests.
 * Routes are `'METHOD /path'` (no query string) mapped to a handler; every
 * request is recorded with its headers and body, so a test can check what
 * was sent -- and that the token went only where it should.
 */

export interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage['headers'];
  body: unknown;
}

export interface Reply {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export type Handler = (request: Recorded, nth: number) => Reply | Promise<Reply>;

export interface FakeApi {
  url: string;
  requests: Recorded[];
  route(key: string, handler: Handler | Reply): void;
  close(): Promise<void>;
}

export const problem = (status: number, code: string, title: string, detail?: string, extra: object = {}): Reply => ({
  status,
  headers: { 'content-type': 'application/problem+json' },
  body: { type: `https://syntra.dev/problems/${code}`, title, status, ...(detail === undefined ? {} : { detail }), ...extra },
});

export async function startFakeApi(): Promise<FakeApi> {
  const routes = new Map<string, Handler>();
  const calls = new Map<string, number>();
  const requests: Recorded[] = [];

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://fake');
        const raw = Buffer.concat(chunks).toString('utf8');
        const recorded: Recorded = {
          method: req.method ?? 'GET',
          path: url.pathname,
          query: url.searchParams,
          headers: req.headers,
          body: raw === '' ? undefined : (JSON.parse(raw) as unknown),
        };
        requests.push(recorded);
        const key = `${recorded.method} ${recorded.path}`;
        const handler = routes.get(key);
        const nth = (calls.get(key) ?? 0) + 1;
        calls.set(key, nth);
        const reply: Reply = handler
          ? await handler(recorded, nth)
          : problem(404, 'not-found', 'Not Found', `No fake route for ${key}`);
        const status = reply.status ?? 200;
        const headers = { 'content-type': 'application/json', ...(reply.headers ?? {}) };
        res.writeHead(status, headers);
        res.end(reply.body === undefined || status === 204 ? '' : JSON.stringify(reply.body));
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    route(key, handler) {
      routes.set(key, typeof handler === 'function' ? handler : () => handler);
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
