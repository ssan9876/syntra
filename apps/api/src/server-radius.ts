import net from 'node:net';
import { prisma } from '@syntra/db';
import { redactValue } from '@syntra/connectors';
import { buildInfo, installTotpVerifier, loadConfig, masterKeyProviderFor } from '@syntra/core';
import { RadiusServer } from '@syntra/protocols/radius';
import { createRadiusBackend } from './radius/backend.js';
import { parseRadiusListenerConfig } from './radius/config.js';
import { defaultRadiusBackendDeps, radiusClientRegistry } from './radius/wiring.js';
import { postgresRateLimitCounter, startRateLimitSweeper } from './plugins/rate-limit-store.js';

/**
 * The RADIUS listener: a process of its own, beside the API, so that a fault
 * in it cannot take HTTP sign-in down with it. Authentication only, PAP only;
 * see docs/guides/radius.md.
 */

/** One JSON line per event, scrubbed the way the API's own log is. */
const line = (level: 'info' | 'warn' | 'error', fields: object, msg: string) =>
  process.stdout.write(
    `${JSON.stringify({ level, time: new Date().toISOString(), component: 'radius', ...(redactValue(fields) as object), msg })}\n`,
  );

const config = loadConfig(process.env);
const listener = parseRadiusListenerConfig(process.env);
const keyProvider = masterKeyProviderFor(config);
// The authenticator-code step verifies TOTP; nothing else is a factor here.
installTotpVerifier(keyProvider);

const rateLimit = config.rateLimitStore === 'postgres' ? postgresRateLimitCounter : memoryCounter();
const stopSweeper =
  config.rateLimitStore === 'postgres'
    ? startRateLimitSweeper(postgresRateLimitCounter, (err) =>
        line('warn', { err: err instanceof Error ? err.message : String(err) }, 'rate-limit sweep failed'),
      )
    : () => undefined;

const registry = radiusClientRegistry(keyProvider, line);
const server = new RadiusServer({
  backend: createRadiusBackend(defaultRadiusBackendDeps({ registry, rateLimit, limits: listener.limits, log: line })),
  log: line,
});

const port = await server.listen(listener.port, listener.host);
line('info', { port, host: listener.host, clients: await registry.count() }, 'radius listening');
line('warn', { port }, 'insecure configuration: RADIUS over UDP hides passwords with MD5 only, keep the network path to its clients trusted');

// Accepts and closes TCP connections while the UDP listener is up: what a
// container health check can test, since neither Docker nor Kubernetes probes UDP.
let health: net.Server | null = null;
if (listener.healthPort !== null) {
  health = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => health!.listen(listener.healthPort!, listener.host, resolve));
  line('info', { port: listener.healthPort }, 'radius health port listening');
}
line('info', { version: buildInfo().version }, 'radius listener started');

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  line('info', { signal }, 'radius listener stopping');
  stopSweeper();
  health?.close();
  await server.close();
  await prisma.$disconnect();
  process.exit(0);
};
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void shutdown(signal));

/** One process, one window per key: the `memory` setting of RATE_LIMIT_STORE. */
function memoryCounter() {
  const windows = new Map<string, { hits: number; resetAt: number }>();
  return {
    async hit(key: string, windowMs: number) {
      const now = Date.now();
      const current = windows.get(key);
      const window = current && current.resetAt > now ? current : { hits: 0, resetAt: now + windowMs };
      window.hits += 1;
      windows.set(key, window);
      if (windows.size > 100_000) {
        for (const [k, w] of windows) if (w.resetAt <= now) windows.delete(k);
      }
      return { hits: window.hits, ttlMs: window.resetAt - now };
    },
    async sweep() {
      return 0;
    },
  };
}
