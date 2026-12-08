import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { TenantClient } from '@syntra/db';
import { currentTenant } from '../../tenant-context.js';

/**
 * Proxy (forward-auth) applications: an application with no sign-in protocol
 * of its own, behind a reverse proxy that asks Syntra about every request.
 *
 * This file holds the settings. `proxy-token.ts` signs the cookie and
 * `proxy-session.ts` answers whether its holder is still signed in and
 * assigned.
 */

export const PROXY_HEADER_DEFAULTS = {
  userHeader: 'Remote-User',
  emailHeader: 'Remote-Email',
  nameHeader: 'Remote-Name',
  groupsHeader: 'Remote-Groups',
} as const;
export type ProxyHeaderField = keyof typeof PROXY_HEADER_DEFAULTS;
export const PROXY_HEADER_FIELDS = Object.keys(PROXY_HEADER_DEFAULTS) as ProxyHeaderField[];

export const PROXY_SESSION_MINUTES_DEFAULT = 60;
export const PROXY_SESSION_MINUTES_MIN = 5;
export const PROXY_SESSION_MINUTES_MAX = 1440;

/** The request header the proxy proves itself with. */
export const PROXY_SECRET_HEADER = 'x-syntra-proxy-secret';

const HEADER_NAME = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

/**
 * Header names an identity may not be sent in: what HTTP, a proxy or Syntra
 * gives a meaning of its own. An application reading `Cookie` or `Host` as a
 * person's login is a misconfiguration nobody would find quickly.
 */
const RESERVED_HEADERS = new Set([
  'accept',
  'authorization',
  'connection',
  'content-length',
  'content-type',
  'cookie',
  'forwarded',
  'host',
  'keep-alive',
  'location',
  'origin',
  'proxy-authorization',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'user-agent',
  'via',
  'www-authenticate',
  'x-real-ip',
  PROXY_SECRET_HEADER,
]);
const RESERVED_HEADER_PREFIXES = ['x-forwarded-', 'x-original-', 'sec-', 'proxy-'];

export class ProxyConfigError extends Error {
  constructor(
    readonly field: 'externalUrl' | ProxyHeaderField | 'sessionMinutes',
    message: string,
  ) {
    super(message);
    this.name = 'ProxyConfigError';
  }
}

/**
 * The application's address as scheme, host and port: `https://wiki.example.com`.
 *
 * An origin and nothing more. The cookie is set for this host, the return
 * address after sign-in is a path on it, and the proxy's forwarded host is
 * compared with it, so a path, query or user name here has no meaning and is
 * refused instead of dropped.
 */
export function normalizeProxyExternalUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ProxyConfigError('externalUrl', 'Not a URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new ProxyConfigError('externalUrl', 'Must start with https:// or http://.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new ProxyConfigError('externalUrl', 'Must not contain a user name or password.');
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.hash !== '') {
    throw new ProxyConfigError('externalUrl', 'Must be an address without a path, such as https://wiki.example.com.');
  }
  return url.origin;
}

/** Throws ProxyConfigError naming the first header that cannot be used. */
export function validateProxyHeaders(headers: Record<ProxyHeaderField, string>): void {
  const seen = new Map<string, ProxyHeaderField>();
  for (const field of PROXY_HEADER_FIELDS) {
    const name = headers[field];
    if (!HEADER_NAME.test(name)) {
      throw new ProxyConfigError(field, `"${name}" is not a header name. Use letters, digits and hyphens.`);
    }
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower) || RESERVED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      throw new ProxyConfigError(field, `"${name}" is reserved.`);
    }
    if (seen.has(lower)) throw new ProxyConfigError(field, `"${name}" is used twice.`);
    seen.set(lower, field);
  }
}

/** A new proxy secret and the digest to store. The secret is shown once. */
export function newProxySecret(): { secret: string; hash: string } {
  const secret = `sps_${randomBytes(32).toString('base64url')}`;
  return { secret, hash: hashProxySecret(secret) };
}

export function hashProxySecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/** Constant-time. A missing header never matches. */
export function proxySecretMatches(presented: string | null | undefined, storedHash: string): boolean {
  if (typeof presented !== 'string' || presented === '') return false;
  const digest = Buffer.from(hashProxySecret(presented), 'utf8');
  const stored = Buffer.from(storedHash, 'utf8');
  return digest.length === stored.length && timingSafeEqual(digest, stored);
}

export interface ProxyConfigView {
  applicationId: string;
  externalUrl: string;
  userHeader: string;
  emailHeader: string;
  nameHeader: string;
  groupsHeader: string;
  sessionMinutes: number;
}

/** The settings and the secret's digest: what the verify endpoint reads. */
export interface ProxyConfigRecord extends ProxyConfigView {
  tenantId: string;
  secretHash: string;
}

function toView(row: ProxyConfigRecord): ProxyConfigView {
  return {
    applicationId: row.applicationId,
    externalUrl: row.externalUrl,
    userHeader: row.userHeader,
    emailHeader: row.emailHeader,
    nameHeader: row.nameHeader,
    groupsHeader: row.groupsHeader,
    sessionMinutes: row.sessionMinutes,
  };
}

export async function findProxyConfig(tx: TenantClient, applicationId: string): Promise<ProxyConfigView | null> {
  const row = await tx.proxyConfig.findUnique({ where: { applicationId } });
  return row ? toView(row) : null;
}

/**
 * The settings of an ACTIVE Proxy application, or null. An inactive
 * application, or one whose type was changed, stops answering here, which is
 * what turns its proxy sessions off.
 */
export async function findActiveProxyConfig(tx: TenantClient, applicationId: string): Promise<ProxyConfigRecord | null> {
  const row = await tx.proxyConfig.findFirst({
    where: { applicationId, application: { status: 'active', type: 'proxy' } },
  });
  return row;
}

export interface ProxyConfigInput {
  externalUrl: string;
  userHeader?: string | undefined;
  emailHeader?: string | undefined;
  nameHeader?: string | undefined;
  groupsHeader?: string | undefined;
  sessionMinutes?: number | undefined;
  /** Replace the proxy secret. The first save always makes one. */
  rotateSecret?: boolean | undefined;
}

/**
 * Writes a Proxy application's settings, and points its portal tile at the
 * external address unless the tile already opens a page on it.
 *
 * Returns the secret only when this call made one: on the first save and on
 * `rotateSecret`. It is not stored and cannot be read back.
 */
export async function upsertProxyConfig(
  tx: TenantClient,
  applicationId: string,
  input: ProxyConfigInput,
): Promise<{ config: ProxyConfigView; secret: string | null }> {
  const tenantId = await currentTenant(tx);
  const existing = await tx.proxyConfig.findUnique({ where: { applicationId } });

  const externalUrl = normalizeProxyExternalUrl(input.externalUrl);
  const headers = {
    userHeader: input.userHeader ?? existing?.userHeader ?? PROXY_HEADER_DEFAULTS.userHeader,
    emailHeader: input.emailHeader ?? existing?.emailHeader ?? PROXY_HEADER_DEFAULTS.emailHeader,
    nameHeader: input.nameHeader ?? existing?.nameHeader ?? PROXY_HEADER_DEFAULTS.nameHeader,
    groupsHeader: input.groupsHeader ?? existing?.groupsHeader ?? PROXY_HEADER_DEFAULTS.groupsHeader,
  };
  validateProxyHeaders(headers);
  const sessionMinutes = input.sessionMinutes ?? existing?.sessionMinutes ?? PROXY_SESSION_MINUTES_DEFAULT;
  if (
    !Number.isInteger(sessionMinutes) ||
    sessionMinutes < PROXY_SESSION_MINUTES_MIN ||
    sessionMinutes > PROXY_SESSION_MINUTES_MAX
  ) {
    throw new ProxyConfigError(
      'sessionMinutes',
      `Must be between ${PROXY_SESSION_MINUTES_MIN} and ${PROXY_SESSION_MINUTES_MAX} minutes.`,
    );
  }

  const fresh = existing === null || input.rotateSecret === true ? newProxySecret() : null;
  const data = { externalUrl, ...headers, sessionMinutes, ...(fresh ? { secretHash: fresh.hash } : {}) };
  const row = existing
    ? await tx.proxyConfig.update({ where: { applicationId }, data })
    : await tx.proxyConfig.create({ data: { tenantId, applicationId, ...data, secretHash: fresh!.hash } });

  const application = await tx.application.findUniqueOrThrow({
    where: { id: applicationId },
    select: { launchUrl: true },
  });
  if (!isOnOrigin(application.launchUrl, externalUrl)) {
    await tx.application.update({ where: { id: applicationId }, data: { launchUrl: `${externalUrl}/` } });
  }

  return { config: toView(row), secret: fresh?.secret ?? null };
}

function isOnOrigin(url: string | null, origin: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/**
 * Where the proxy's routes for one application live, on Syntra and on the
 * application's host. The tenant is in the path because neither the address
 * a proxy calls Syntra at nor the application's host is a tenant's hostname.
 */
export function forwardAuthPath(tenantId: string, applicationId: string): string {
  return `/api/forward-auth/${tenantId}/${applicationId}`;
}

/**
 * The session cookie on the application's host. Named per application, so two
 * Proxy applications on one host do not overwrite each other's.
 *
 * `__Host-` on https: the browser then accepts it only Secure, for path `/`
 * and without a Domain, so a sibling host (`evil.example.com`) cannot plant
 * its own signed-in cookie on `wiki.example.com` and sign the person in to
 * the application as somebody else.
 */
export function proxyCookieName(applicationId: string, externalUrl: string): string {
  const prefix = externalUrl.startsWith('https:') ? '__Host-' : '';
  return `${prefix}syntra_proxy_${applicationId.replace(/-/g, '').slice(0, 12)}`;
}

/** The cookie that ties a sign-in to the browser that started it. */
export function proxyStateCookieName(applicationId: string): string {
  return `syntra_proxy_state_${applicationId.replace(/-/g, '').slice(0, 12)}`;
}
