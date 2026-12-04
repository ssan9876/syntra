import { prisma } from '@syntra/db';
import { redactValue } from '@syntra/connectors';
import { buildInfo, loadConfig } from '@syntra/core';
import { LdapServer } from '@syntra/protocols/ldap';
import { createLdapBackend } from './ldap/backend.js';
import { defaultLdapBackendDeps } from './ldap/wiring.js';
import { parseLdapListenerConfig } from './ldap/config.js';
import { postgresRateLimitCounter, startRateLimitSweeper } from './plugins/rate-limit-store.js';

/**
 * The LDAP listener: a process of its own, beside the API, so that a fault in
 * it cannot take HTTP sign-in down with it. Read-only; see
 * docs/guides/ldap.md.
 */

/** One JSON line per event, scrubbed the way the API's own log is. */
const line = (level: 'info' | 'warn' | 'error', fields: object, msg: string) =>
  process.stdout.write(
    `${JSON.stringify({ level, time: new Date().toISOString(), component: 'ldap', ...(redactValue(fields) as object), msg })}\n`,
  );

const config = loadConfig(process.env);
const listener = parseLdapListenerConfig(process.env);

const rateLimit = config.rateLimitStore === 'postgres' ? postgresRateLimitCounter : memoryCounter();
const stopSweeper =
  config.rateLimitStore === 'postgres'
    ? startRateLimitSweeper(postgresRateLimitCounter, (err) =>
        line('warn', { err: err instanceof Error ? err.message : String(err) }, 'rate-limit sweep failed'),
      )
    : () => undefined;

const server = new LdapServer({
  backend: createLdapBackend(
    defaultLdapBackendDeps({
      rateLimit,
      limits: { perAddress: config.authRateLimitMax, perTenant: config.authRateLimitTenantMax },
      log: line,
    }),
  ),
  tls: listener.tls,
  requireTlsForBind: !listener.allowPlaintextBind,
  log: line,
});

if (listener.plainPort !== null) {
  const port = await server.listenPlain(listener.plainPort, listener.host);
  line('info', { port, starttls: server.tlsAvailable }, 'ldap listening');
}
if (listener.tlsPort !== null) {
  const port = await server.listenTls(listener.tlsPort, listener.host);
  line('info', { port }, 'ldaps listening');
}
if (!listener.tls) {
  line('warn', { variable: 'TLS_CERT_FILE' }, 'insecure configuration: no TLS certificate, LDAPS and StartTLS are off');
}
if (listener.allowPlaintextBind) {
  line('warn', { variable: 'LDAP_ALLOW_PLAINTEXT_BIND' }, 'insecure configuration: passwords accepted without TLS');
}
line('info', { version: buildInfo().version }, 'ldap listener started');

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  line('info', { signal }, 'ldap listener stopping');
  stopSweeper();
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
