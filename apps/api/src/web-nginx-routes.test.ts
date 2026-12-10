import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { loadConfig, memoryTransport } from '@syntra/core';
import { buildApp } from './app.js';

/**
 * The web container's nginx serves the console and forwards the API's paths.
 * A path it does not forward falls through to `location /` and answers the
 * console's index.html with a 200: `/ssh/applications/…/revoked-keys` did, and
 * the SSH fetch script then wrote HTML into sshd's RevokedKeys file. This test
 * reads the API's route table and nginx.conf and checks every API route
 * reaches a location that proxies to the API.
 */

const conf = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../web/nginx.conf'),
  'utf8',
).replace(/\r\n/g, '\n');

interface Location {
  exact: boolean;
  path: string;
  proxied: boolean;
}

/** The server's top-level `location` blocks, two spaces in. */
const locations: Location[] = [...conf.matchAll(/\n {2}location (=\s+)?(\S+) \{([\s\S]*?)\n {2}\}/g)].map((m) => ({
  exact: m[1] !== undefined,
  path: m[2]!,
  proxied: /proxy_pass http:\/\/api:3000;/.test(m[3]!),
}));

/** nginx's choice for a URI: an exact match, else the longest prefix. */
function locationFor(uri: string): Location | undefined {
  const exact = locations.find((l) => l.exact && l.path === uri);
  if (exact) return exact;
  return locations
    .filter((l) => !l.exact && uri.startsWith(l.path))
    .sort((a, b) => b.path.length - a.path.length)[0];
}

/** A concrete URI for a Fastify pattern: `:id` and `*` filled in. */
const sample = (url: string) => url.replace(/:[^/]+/g, 'x').replace(/\*$/, 'x');

let app: FastifyInstance;

beforeAll(async () => {
  const config = loadConfig({
    DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
    PORT: '3000',
    PUBLIC_URL: 'https://syntra.example.com',
    SESSION_SECRET: 'x'.repeat(32),
    MASTER_KEY: Buffer.alloc(32, 0).toString('base64'),
    SMTP_URL: 'smtp://127.0.0.1:1',
    METRICS_TOKEN: 'm'.repeat(32),
    RATE_LIMIT_STORE: 'memory',
  });
  app = await buildApp(config, { logger: false, transport: memoryTransport() });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('the web container nginx', () => {
  it('forwards every API route to the API', () => {
    const unrouted = [...new Set(app.routeCatalog.map((r) => r.url))]
      .filter((url) => url !== '/' && url !== '*')
      .filter((url) => !locationFor(sample(url))?.proxied);
    expect(unrouted).toEqual([]);
  });

  it('forwards the SSH server fetch routes', () => {
    expect(locationFor('/ssh/applications/x/ca-keys')?.proxied).toBe(true);
    expect(locationFor('/ssh/applications/x/revoked-keys')?.proxied).toBe(true);
  });

  it('keeps the portal SSH page with the console', () => {
    expect(locationFor('/ssh')).toMatchObject({ path: '/', proxied: false });
  });
});
