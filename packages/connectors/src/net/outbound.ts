import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import ipaddr from 'ipaddr.js';
import { scrubUrl } from '../observability/redact.js';
import { assertOutboundAllowedInDemo } from './demo.js';

/**
 * Whether an address is one an outbound fetch may connect to.
 *
 * An allow-list: only what `ipaddr` calls `unicast`, the ordinary public
 * address space. Loopback, link-local (cloud metadata), private, unique-local,
 * carrier-grade NAT, multicast, documentation, benchmarking, 6to4, Teredo and
 * every range `ipaddr` learns about in a later release are refused without
 * being named here. A deny-list has to know every special range; this does
 * not.
 *
 * `ipaddr.process` unwraps an IPv4-mapped IPv6 address to its IPv4 form before
 * classifying. `ipaddr.parse` would answer `ipv4Mapped` for
 * `::ffff:169.254.169.254`, which is not `unicast` either, so the control
 * holds both ways.
 *
 * Anything that will not parse is blocked, not allowed. A classifier that
 * fails open is not a control.
 */
export function classifyAddress(
  address: string,
  scope: AddressScope = 'public',
): 'allowed' | 'blocked' {
  let parsed: ReturnType<typeof ipaddr.process>;
  try {
    parsed = ipaddr.process(address);
  } catch {
    return 'blocked';
  }
  if (scope === 'directory') {
    if (METADATA_ADDRESSES.has(parsed.toNormalizedString())) return 'blocked';
    return DIRECTORY_RANGES.has(parsed.range()) ? 'allowed' : 'blocked';
  }
  return parsed.range() === 'unicast' ? 'allowed' : 'blocked';
}

/**
 * Which address space a connection may reach without `OUTBOUND_ALLOW_PRIVATE`.
 *
 * - `public`: ordinary public unicast only. Every HTTP connection.
 * - `directory`: public unicast plus the private ranges a domain controller or
 *   LDAP server sits on (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7).
 *   Loopback, link-local, the cloud metadata addresses and every other special
 *   range stay refused. LDAP and Active Directory connections, which reached
 *   private addresses unchecked before this scope existed.
 */
export type AddressScope = 'public' | 'directory';

const DIRECTORY_RANGES = new Set(['unicast', 'private', 'uniqueLocal', 'carrierGradeNat']);

/**
 * Cloud instance metadata services that sit inside a range `directory`
 * allows: AWS's IPv6 endpoint (unique-local) and Alibaba's (carrier-grade
 * NAT). 169.254.169.254 is link-local and refused by range already; it is
 * listed so the set reads as complete.
 */
const METADATA_ADDRESSES = new Set(
  ['169.254.169.254', 'fd00:ec2::254', '100.100.100.200'].map((a) =>
    ipaddr.parse(a).toNormalizedString(),
  ),
);

/**
 * The refusal for a name that resolves somewhere it may not go.
 *
 * The ADDRESS is deliberately not in it. The message reaches an
 * administrator's screen, and reporting what a name resolves to inside the
 * network turns a settings form into the reconnaissance tool this check
 * exists to prevent.
 */
export function privateAddressRefusal(hostname: string): Error {
  return new Error(
    `${hostname} resolves to a private network address. Set OUTBOUND_ALLOW_PRIVATE=true to allow it.`,
  );
}

/**
 * A URL as an error message may show it: origin and path, without the query
 * (which can carry a credential) or any user:password.
 */
export function shownUrl(url: URL): string {
  return `${url.origin}${url.pathname}`;
}

/** One resolved address, as `dns.lookup` returns it. */
export interface ResolvedAddress {
  address: string;
  family: number;
}

export type AddressResolver = (host: string) => Promise<ResolvedAddress[]>;

const systemResolver: AddressResolver = (host) => lookup(host, { all: true });

/**
 * Resolves a host, checks EVERY address it resolves to, and returns the one
 * the connection must then be pinned to (see `pinnedLookup`).
 *
 * Every address, not the first: a name answering with one public and one
 * internal address is refused, because which of them a socket would pick is
 * not this function's to decide.
 */
export async function resolveOutboundAddress(
  host: string,
  options: {
    allowPrivateAddresses?: boolean | undefined;
    scope?: AddressScope | undefined;
    resolve?: AddressResolver | undefined;
  } = {},
): Promise<ResolvedAddress> {
  const resolved = await (options.resolve ?? systemResolver)(host);
  if (resolved.length === 0) {
    throw new Error(`${host} resolves to no address`);
  }
  if (!options.allowPrivateAddresses) {
    for (const entry of resolved) {
      if (classifyAddress(entry.address, options.scope) === 'blocked') {
        throw privateAddressRefusal(host);
      }
    }
  }
  return resolved[0]!;
}

/**
 * A `lookup` for `net.connect`, `tls.connect` or `http.request` that answers
 * with the address `resolveOutboundAddress` checked and nothing else.
 *
 * The socket's `host` stays the original name, so TLS SNI and the
 * certificate's name check still use it; only the address the socket dials is
 * fixed. Handles both shapes Node asks for: a single answer, and `all: true`,
 * which `autoSelectFamily` uses.
 */
export function pinnedLookup(pinned: ResolvedAddress): LookupFunction {
  return (_hostname, lookupOptions, callback) => {
    if (lookupOptions.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    callback(null, pinned.address, pinned.family);
  };
}

export interface OutboundOptions {
  /** Lifts the private-address refusal. From `OUTBOUND_ALLOW_PRIVATE`. */
  allowPrivateAddresses?: boolean | undefined;
  maxBytes?: number | undefined;
  /** How long the socket may sit idle. */
  timeoutMs?: number | undefined;
  /**
   * How long the whole request may take, name lookup to last byte. The idle
   * timeout alone lets a server that sends one byte every few seconds hold a
   * request open for ever. Default: three times `timeoutMs`.
   */
  deadlineMs?: number | undefined;
}

export const DEFAULT_MAX_BYTES = 1_048_576;
export const DEFAULT_TIMEOUT_MS = 10_000;

/** The total deadline for a request with this idle timeout. */
export function deadlineFor(options: Pick<OutboundOptions, 'timeoutMs' | 'deadlineMs'>): number {
  return options.deadlineMs ?? (options.timeoutMs ?? DEFAULT_TIMEOUT_MS) * 3;
}

/**
 * Refuses a URL an administrator typed, without making a request.
 *
 * The same judgements `fetchExternalDocument` and `guardedFetch` make, minus
 * the fetch — for the case where a URL is being SAVED and the operator should
 * be told now rather than by a delivery that silently never lands.
 * `classifyAddress` is shared, so a settings form and the socket cannot
 * disagree about which addresses are reachable.
 *
 * It is not a substitute for the check at request time. A name that resolves
 * publicly today can be repointed inside the network tomorrow, and only the
 * check that runs against the connection — the one that pins the socket to the
 * address it classified — closes that. This is the early, friendly half.
 */
export async function assertOutboundUrl(
  rawUrl: string,
  options: OutboundOptions & { resolve?: (host: string) => Promise<string[]> },
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`not a usable address: ${scrubUrl(rawUrl) ?? ''}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(
      `only http and https addresses may be used, not ${url.protocol.replace(':', '')}`,
    );
  }
  // A credential in a URL is sent on every request and shown on every settings
  // screen, and nothing in this system treats it as a secret. Refused at the
  // door rather than stored and leaked.
  if (url.username !== '' || url.password !== '') {
    throw new Error(
      'put the credential in a header at the receiving end, not in the URL',
    );
  }

  if (options.allowPrivateAddresses) return;

  const resolver =
    options.resolve ??
    (async (host: string) => (await lookup(host, { all: true })).map((a) => a.address));
  const addresses = await resolver(url.hostname).catch(() => []);
  if (addresses.length === 0) {
    throw new Error(`${url.hostname} resolves to no address this deployment may reach`);
  }
  for (const address of addresses) {
    if (classifyAddress(address) === 'blocked') throw privateAddressRefusal(url.hostname);
  }
}

/**
 * Fetches a document from an address an administrator supplied.
 *
 * **Every resolved address is checked, and the connection is then pinned to
 * the one that was checked.** Resolving, checking, and then handing the
 * hostname to a fetch would leave a DNS-rebinding window: a name that answered
 * with a public address for the check can answer with `169.254.169.254` for
 * the connection microseconds later, and that is the usual way this is
 * exploited rather than an exotic one. Connecting to the literal address, with
 * the `Host` header and TLS `servername` still set to the original hostname,
 * closes it — certificate validation is unaffected because `servername` drives
 * both SNI and the name check.
 *
 * Redirects are refused rather than followed: a public hostname that redirects
 * inward defeats the check just as thoroughly as a rebinding one, and no
 * legitimate metadata document needs a redirect.
 *
 * Never called inside a transaction — this is network I/O and Global
 * Constraint 1 applies.
 */
export async function fetchExternalDocument(
  rawUrl: string,
  options: OutboundOptions,
): Promise<string> {
  const started = Date.now();
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`not a usable address: ${scrubUrl(rawUrl) ?? ''}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`only http and https addresses may be fetched, not ${url.protocol}`);
  }
  assertOutboundAllowedInDemo(url.hostname);
  const shown = shownUrl(url);

  // The first resolved address, and the connection is pinned to it.
  const { address } = await resolveOutboundAddress(url.hostname, options);
  const secure = url.protocol === 'https:';
  const send = secure ? httpsRequest : httpRequest;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  return new Promise<string>((resolve, reject) => {
    const req = send(
      {
        host: address,
        servername: secure ? url.hostname : undefined,
        port: url.port !== '' ? Number(url.port) : secure ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: { host: url.host, accept: 'application/xml, text/xml, application/json' },
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          reject(new Error(`${shown} answered with a redirect, which is not followed`));
          return;
        }
        if (status < 200 || status >= 300) {
          res.destroy();
          reject(new Error(`${shown} answered ${status}`));
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new Error(`${shown} returned a document that is too large`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(deadline);
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
        res.on('error', reject);
      },
    );
    const late = () =>
      req.destroy(Object.assign(new Error(`${shown} did not answer in time`), { code: 'ETIMEDOUT' }));
    const deadline = setTimeout(late, Math.max(0, deadlineFor(options) - (Date.now() - started)));
    req.on('close', () => clearTimeout(deadline));
    req.on('timeout', late);
    req.on('error', reject);
    req.end();
  });
}
