import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/**
 * The two signed values of a forward-auth sign-in.
 *
 * `session` is the cookie on the application's host. It names a Syntra
 * session and one application, and is good until `expiresAt` AND for as long
 * as that session is live and its person assigned: the signature is checked
 * on every request, the rest through `readProxyIdentity`.
 *
 * `code` carries a sign-in from Syntra's host to the application's host in a
 * URL. It lives a minute and is bound to the browser that started the
 * sign-in through `state`, the digest of a cookie only that browser holds on
 * the application's host. It is not stored, so nothing marks it as used: a
 * copy is worth nothing without that cookie, which the callback clears.
 *
 * HMAC-SHA-256 under a key derived from `SESSION_SECRET`. Verifying one costs
 * no database read and no public-key operation, which matters because a
 * reverse proxy verifies the cookie on every request it serves.
 */

export type ProxyTokenPurpose = 'session' | 'code';

interface Common {
  tenantId: string;
  applicationId: string;
  sessionId: string;
  userId: string;
  expiresAt: Date;
}
export type ProxySessionToken = Common & { purpose: 'session' };
export type ProxyCodeToken = Common & {
  purpose: 'code';
  /** SHA-256, hex, of the browser's state cookie. */
  state: string;
  /** The path to return to on the application's host. */
  returnTo: string;
};
export type ProxyToken = ProxySessionToken | ProxyCodeToken;

const VERSION = 'v1';
/** Longer than any token this module signs; a cookie beyond it is not parsed. */
const MAX_TOKEN_LENGTH = 4096;

/** The signing key for this installation's forward-auth tokens. */
export function proxyTokenKey(sessionSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', sessionSecret, '', 'syntra forward-auth token v1', 32));
}

function mac(key: Buffer, body: string): Buffer {
  return createHmac('sha256', key).update(`${VERSION}.${body}`, 'utf8').digest();
}

export function signProxyToken(key: Buffer, token: ProxyToken): string {
  const body = Buffer.from(
    JSON.stringify({
      p: token.purpose,
      t: token.tenantId,
      a: token.applicationId,
      s: token.sessionId,
      u: token.userId,
      e: Math.floor(token.expiresAt.getTime() / 1000),
      ...(token.purpose === 'code' ? { b: token.state, r: token.returnTo } : {}),
    }),
    'utf8',
  ).toString('base64url');
  return `${VERSION}.${body}.${mac(key, body).toString('base64url')}`;
}

/**
 * The token, if it was signed here for this purpose, tenant and application
 * and has not expired. Null otherwise, without saying which check failed.
 */
export function verifyProxyToken<P extends ProxyTokenPurpose>(
  key: Buffer,
  value: string | null | undefined,
  expected: { purpose: P; tenantId: string; applicationId: string },
  now: number = Date.now(),
): Extract<ProxyToken, { purpose: P }> | null {
  if (typeof value !== 'string' || value.length > MAX_TOKEN_LENGTH) return null;
  const parts = value.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const [, body, signature] = parts as [string, string, string];

  const presented = Buffer.from(signature, 'base64url');
  const wanted = mac(key, body);
  if (presented.length !== wanted.length || !timingSafeEqual(presented, wanted)) return null;

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (raw.p !== expected.purpose || raw.t !== expected.tenantId || raw.a !== expected.applicationId) return null;
  if (typeof raw.s !== 'string' || typeof raw.u !== 'string' || typeof raw.e !== 'number') return null;
  if (raw.e * 1000 <= now) return null;

  const common: Common = {
    tenantId: expected.tenantId,
    applicationId: expected.applicationId,
    sessionId: raw.s,
    userId: raw.u,
    expiresAt: new Date(raw.e * 1000),
  };
  if (expected.purpose === 'session') {
    return { ...common, purpose: 'session' } as Extract<ProxyToken, { purpose: P }>;
  }
  if (typeof raw.b !== 'string' || typeof raw.r !== 'string') return null;
  return { ...common, purpose: 'code', state: raw.b, returnTo: raw.r } as Extract<ProxyToken, { purpose: P }>;
}
