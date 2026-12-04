import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { loadConfig, memoryTransport } from '@syntra/core';
import { buildApp } from './app.js';
import { DEMO_REFUSED_ROUTES } from './demo-mode.js';

/**
 * Demo mode's refused actions, against the real application and its real
 * route table. No database: the refusal runs before any session or tenant
 * lookup, so a refused request never reaches one. Built the way
 * `openapi/generate.ts` builds the app, with a database URL nothing answers.
 *
 * The DB-backed half -- sign-in, reads, and a refused action succeeding with
 * demo mode off -- is `routes/admin/demo-mode.test.ts`.
 */

const env = (demo: boolean) => ({
  DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
  PORT: '3000',
  PUBLIC_URL: 'https://demo.syntra.test',
  SESSION_SECRET: 'x'.repeat(32),
  MASTER_KEY: Buffer.alloc(32, 0).toString('base64'),
  SMTP_URL: 'smtp://maildev:1025',
  RATE_LIMIT_STORE: 'memory',
  ...(demo ? { SYNTRA_DEMO: '1' } : {}),
});

let demo: FastifyInstance;
let normal: FastifyInstance;

beforeAll(async () => {
  demo = await buildApp(loadConfig(env(true)), { logger: false, transport: memoryTransport() });
  normal = await buildApp(loadConfig(env(false)), { logger: false, transport: memoryTransport() });
  await Promise.all([demo.ready(), normal.ready()]);
});

afterAll(async () => {
  await Promise.all([demo.close(), normal.close()]);
});

const ID = '00000000-0000-4000-8000-000000000001';
const concrete = (template: string) =>
  template
    .replace(':name', 'syntra-2026-12-04T03-00-00Z.dump')
    .replace(':key', 'target:00000000-0000-4000-8000-000000000001')
    .replace(/:[a-zA-Z]+/g, ID);

const send = (app: FastifyInstance, method: string, url: string) =>
  app.inject({
    method: method as 'POST',
    url,
    headers: { host: 'demo.syntra.test', 'content-type': 'application/json' },
    payload: '{}',
  });

const DETAIL = {
  break_glass: 'Break-glass is turned off in this demo.',
  update: 'Updates are turned off in this demo.',
  backup: 'Backups and restores are turned off in this demo.',
  credential: 'Credential changes are turned off in this demo.',
  api_token: 'New API tokens are turned off in this demo.',
} as const;

describe('demo mode refused actions', () => {
  it('names only routes the application has', () => {
    const registered = new Set(demo.routeCatalog.map((route) => `${route.method} ${route.url}`));
    const missing = Object.keys(DEMO_REFUSED_ROUTES).filter((route) => !registered.has(route));
    expect(missing).toEqual([]);
  });

  for (const [route, action] of Object.entries(DEMO_REFUSED_ROUTES)) {
    const [method, template] = route.split(' ') as [string, string];

    describe(route, () => {
      it('is refused in demo mode', async () => {
        const res = await send(demo, method, concrete(template));
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({
          type: 'https://syntra.dev/problems/demo-mode',
          title: 'Turned off in this demo',
          detail: DETAIL[action],
          action,
        });
      });

      it('is not refused when demo mode is off', async () => {
        const res = await send(normal, method, concrete(template));
        expect(String(res.body)).not.toContain('/problems/demo-mode');
      });
    });
  }

  it('leaves the reads beside them alone', async () => {
    for (const url of [
      '/api/admin/backups',
      '/api/admin/break-glass',
      '/api/admin/update',
      '/api/admin/credentials',
      `/api/admin/users/${ID}/tokens`,
    ]) {
      const res = await demo.inject({ method: 'GET', url, headers: { host: 'demo.syntra.test' } });
      expect(String(res.body), url).not.toContain('/problems/demo-mode');
    }
  });

  it('leaves sign-in and token revocation alone', async () => {
    for (const [method, url] of [
      ['POST', '/api/auth/login'],
      ['DELETE', `/api/admin/users/${ID}/tokens/${ID}`],
    ] as const) {
      const res = await send(demo, method, url);
      expect(String(res.body), url).not.toContain('/problems/demo-mode');
    }
  });
});
