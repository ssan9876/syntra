import { connect as netConnect, isIP } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';
import { Client, type ClientOptions } from 'ldapts';
import { z } from 'zod';
import { ldapConfigSchema } from './config.js';
import { pinnedLookup, resolveOutboundAddress } from '../net/outbound.js';
import { assertOutboundAllowedInDemo, hostOf } from '../net/demo.js';

/**
 * `LdapConfig` (see config.ts) is the schema's *input* type: defaulted fields
 * (orgUnitFilter, pageSize, ...) are optional there, matching what a caller is
 * actually allowed to omit. This is the *output* type instead -- every
 * defaulted field guaranteed present -- which is what everything past
 * `normalise()` operates on.
 */
export type ResolvedLdapConfig = z.output<typeof ldapConfigSchema> & {
  bindPassword: string;
};

/**
 * Opens a connection, secures it if the config says to, and binds as whoever
 * is named.
 *
 * Here rather than inside `connector.ts` because write-back needs to bind as
 * *the user*, not as the service account, and a second copy of this would be a
 * second place for the StartTLS-before-bind ordering to be got wrong. The
 * ordering is not negotiable: the bind carries the password.
 */
export async function openBound(
  config: ResolvedLdapConfig,
  bindDn: string,
  bindPassword: string,
): Promise<Client> {
  assertOutboundAllowedInDemo(hostOf(config.url));
  const tlsOptions = { rejectUnauthorized: config.rejectUnauthorized };

  // ldapts treats the mere presence of `tlsOptions` (any defined key) as a
  // request for an implicit-TLS connection, independent of the URL scheme.
  // Only pass it to the constructor for `ldaps`; a `starttls` connection
  // starts out as plaintext and takes its options from startTLS() below, and
  // a `plain` one would get a TLS ClientHello thrown at a plaintext listener
  // and the socket would drop.
  const client = new Client({
    url: config.url,
    ...(await pinnedTransport(config.url)),
    // Without these ldapts waits forever, and "forever" is reachable from
    // outside: a host that black-holes packets, or one that accepts the
    // connection and never answers the bind, holds this call -- and the
    // request handler that made it -- open until something else gives up.
    connectTimeout: config.connectTimeoutMs,
    timeout: config.timeoutMs,
    ...(config.tlsMode === 'ldaps' ? { tlsOptions } : {}),
  });
  try {
    if (config.tlsMode === 'starttls') {
      await client.startTLS(tlsOptions);
    }
    await client.bind(bindDn, bindPassword);
  } catch (cause) {
    // A rejected bind (bad credentials) throws without ldapts destroying the
    // socket underneath it -- unlike a connection-level failure (refused,
    // timed out), which the library self-cleans. Left alone, this leaves a
    // live, authenticated-at-the-TCP-level-but-not-bound socket open to the
    // server on every failed bind. unbind() tears down the socket even though
    // the client was never successfully bound.
    await client.unbind().catch(() => undefined);
    throw cause;
  }
  return client;
}

/**
 * Whether this connection protects what is sent over it.
 *
 * Read before any write-back, and the reason is narrow: a password sent over
 * `plain` is a password on the wire in cleartext. Active Directory refuses the
 * write anyway, and refusing here is not a substitute for that -- it is so
 * that the refusal happens *before* the password is transmitted rather than
 * after. A non-AD directory that accepts the write would otherwise have taken
 * it in the clear and returned success.
 */
export function isEncrypted(config: ResolvedLdapConfig): boolean {
  return config.tlsMode === 'ldaps' || config.tlsMode === 'starttls';
}

/**
 * Socket factories for `ldapts` that connect only to an address the outbound
 * guard has checked, under the `directory` scope: private ranges allowed,
 * loopback, link-local and cloud metadata refused, everything allowed when
 * `OUTBOUND_ALLOW_PRIVATE=true`.
 *
 * The host is resolved and every address checked here, before the client
 * exists, and the sockets are then pinned to the checked address through
 * `lookup`. `host` stays the configured name, so TLS (`ldaps` and the
 * StartTLS upgrade alike) sends it as SNI and verifies the certificate
 * against it, not against the address.
 *
 * Shared with the Active Directory target connector.
 */
export async function pinnedTransport(
  url: string,
): Promise<Pick<ClientOptions, 'createConnection' | 'createSecureConnection'>> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[(.*)\]$/, '$1') || 'localhost';
  } catch {
    // ldapts refuses the URL itself, with its own message.
    return {};
  }
  const lookup = pinnedLookup(
    await resolveOutboundAddress(host, {
      scope: 'directory',
      allowPrivateAddresses: process.env.OUTBOUND_ALLOW_PRIVATE === 'true',
    }),
  );
  const servername = isIP(host) === 0 ? { servername: host } : {};

  const createConnection = ((port: number, connectHost: string) =>
    netConnect({ port, host: connectHost, lookup })) as typeof netConnect;

  // ldapts calls this two ways: `(port, host, tlsOptions)` for ldaps://, and
  // `(options)` with the plaintext socket for StartTLS.
  const createSecureConnection = ((
    portOrOptions: number | ConnectionOptions,
    connectHost?: string,
    tlsOptions?: ConnectionOptions,
  ) =>
    tlsConnect(
      typeof portOrOptions === 'number'
        ? { ...servername, ...tlsOptions, port: portOrOptions, host: connectHost, lookup }
        : { ...servername, ...portOrOptions },
    )) as typeof tlsConnect;

  return { createConnection, createSecureConnection };
}
