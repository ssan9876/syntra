import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { guardedFetch } from '../net/guarded-fetch.js';
import { EMAIL_LOCAL_PART_MAX_LENGTH, EMAIL_MAX_LENGTH } from '../naming.js';
import { retryAfterMs } from '../net/retry.js';
import { TokenRequestError, tokenFailure } from './token-error.js';

/**
 * Google service-account authentication with domain-wide delegation: a JWT
 * signed with the service account's private key, exchanged at Google's token
 * endpoint for an access token that acts as `subject` (RFC 7523, and Google's
 * "Using OAuth 2.0 for Server to Server Applications").
 *
 * The vault credential is the whole JSON key file. The document names only the
 * admin to impersonate and the scopes; the private key never appears in it.
 */

/** The fields of a Google JSON key file this flow reads. */
export interface ServiceAccountKey {
  clientEmail: string;
  /** The numeric OAuth client id, shown in the Admin console's delegation list. */
  clientId: string | undefined;
  privateKeyId: string | undefined;
  privateKey: KeyObject;
  tokenUri: string;
}

export interface ServiceAccountAuth {
  subject: string;
  scopes: readonly string[];
}

/** Google's token endpoint, used when a key file names none. */
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

/** Google refuses an assertion that lives longer than an hour. */
const ASSERTION_LIFETIME_S = 3600;

/** Refreshed this far before expiry, so a token never expires mid-run. */
const TOKEN_SKEW_MS = 60_000;

const PASTE_KEY = 'Save the whole JSON key file as the credential.';

/** A credential that cannot be a service-account key. Never retried. */
function badKey(problem: string): TokenRequestError {
  return new TokenRequestError(`Google service-account key ${problem}. ${PASTE_KEY}`, 'unauthorized');
}

/**
 * Reads the vault credential as a Google JSON key file, or throws a
 * `TokenRequestError` naming what is missing.
 *
 * The messages never quote the credential: a half-pasted key is still a
 * private key.
 */
export function parseServiceAccountKey(credential: string): ServiceAccountKey {
  if (credential.trim() === '') throw badKey('is missing from the vault');
  let raw: unknown;
  try {
    raw = JSON.parse(credential);
  } catch {
    throw badKey('is not valid JSON');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badKey('is not a JSON object');
  }
  const key = raw as Record<string, unknown>;
  if (key.type !== undefined && key.type !== 'service_account') {
    throw badKey(`has type "${String(key.type).slice(0, 40)}", not "service_account"`);
  }
  const text = (name: string): string | undefined => {
    const value = key[name];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
  };
  const clientEmail = text('client_email');
  if (clientEmail === undefined) throw badKey('has no "client_email"');
  const pem = text('private_key');
  if (pem === undefined) throw badKey(`for ${clientEmail} has no "private_key"`);
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    throw badKey(`for ${clientEmail} has an unreadable "private_key"`);
  }
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw badKey(`for ${clientEmail} has a "private_key" that is not RSA`);
  }
  const tokenUri = text('token_uri') ?? DEFAULT_TOKEN_URI;
  // The signed assertion is a bearer credential for the next hour; it goes
  // over https or not at all, as `oauth2`'s `tokenUrl` does.
  if (!/^https:\/\//i.test(tokenUri)) {
    throw badKey(`for ${clientEmail} has a "token_uri" that does not start with https://`);
  }
  return {
    clientEmail,
    clientId: text('client_id'),
    privateKeyId: text('private_key_id'),
    privateKey,
    tokenUri,
  };
}

const base64url = (value: Buffer | string): string => Buffer.from(value).toString('base64url');

/**
 * The signed JWT assertion: RS256, `iss` the service account, `sub` the admin
 * it acts as, `aud` the token endpoint, valid for one hour from `now`.
 */
export function serviceAccountAssertion(
  key: ServiceAccountKey,
  auth: ServiceAccountAuth,
  now: number = Date.now(),
): string {
  const iat = Math.floor(now / 1000);
  const header = { alg: 'RS256', typ: 'JWT', ...(key.privateKeyId ? { kid: key.privateKeyId } : {}) };
  const claims = {
    iss: key.clientEmail,
    sub: auth.subject,
    scope: auth.scopes.join(' '),
    aud: key.tokenUri,
    iat,
    exp: iat + ASSERTION_LIFETIME_S,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signature = sign('sha256', Buffer.from(signingInput), key.privateKey);
  return `${signingInput}.${base64url(signature)}`;
}

/** Process-wide and in memory only, for the reasons `client.ts` gives for `oauth2`. */
const tokens = new Map<string, { value: string; expiresAt: number }>();

/** Forgets every cached service-account token. */
export function forgetServiceAccountTokens(): void {
  tokens.clear();
}

/**
 * The OAuth error code (RFC 6749 section 5.2) of a refused token request, and
 * nothing else from its body. `error_description` is never read: it is free
 * text a token endpoint may fill with the request.
 */
function oauthErrorCode(text: string): string | undefined {
  try {
    const code = (JSON.parse(text) as { error?: unknown }).error;
    return typeof code === 'string' && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/** The next step for the codes an administrator can act on. */
function nextStep(code: string | undefined, key: ServiceAccountKey, auth: ServiceAccountAuth): string {
  switch (code) {
    case 'unauthorized_client':
      return ` Authorize client ID ${key.clientId ?? key.clientEmail} for the scopes under domain-wide delegation in the Google Admin console.`;
    case 'invalid_grant':
      return ` Check that ${auth.subject} is an active user and that the key has not been deleted.`;
    default:
      return '';
  }
}

/** Whitespace or a brace: neither belongs in an address, and braces mark a placeholder. */
const FORBIDDEN = /[\s{}]/;

/**
 * Whether `subject` can be impersonated: a plain email address, not a
 * placeholder. Split and scanned rather than matched by one pattern: a
 * pattern with adjacent repeated classes backtracks polynomially on
 * input such as `!@!.!.!.…` (CodeQL js/polynomial-redos).
 */
export function isServiceAccountSubject(subject: string): boolean {
  if (subject.length > EMAIL_MAX_LENGTH || FORBIDDEN.test(subject)) return false;
  const parts = subject.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts as [string, string];
  if (local === '' || local.length > EMAIL_LOCAL_PART_MAX_LENGTH) return false;
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1;
}

/**
 * An access token for `auth`, from the cache while it has more than a minute
 * left, otherwise from the key's token endpoint through `guardedFetch`.
 */
export async function serviceAccountToken(
  auth: ServiceAccountAuth,
  credential: string,
  allowPrivateAddresses: boolean,
): Promise<string> {
  if (!isServiceAccountSubject(auth.subject)) {
    throw new TokenRequestError(
      `Admin to impersonate "${auth.subject.slice(0, 100)}" is not an email address. Set auth.subject to a Google Workspace admin.`,
      'rejected',
    );
  }
  const key = parseServiceAccountKey(credential);
  // The key's digest, not the key: a rotated key must not reuse the old
  // key's token, and the cache must not hold a private key as a map key.
  const keyDigest = createHash('sha256').update(key.privateKey.export({ type: 'pkcs8', format: 'pem' })).digest('hex');
  const cacheKey = JSON.stringify([key.tokenUri, key.clientEmail, keyDigest, auth.subject, auth.scopes]);
  const cached = tokens.get(cacheKey);
  if (cached && cached.expiresAt - TOKEN_SKEW_MS > Date.now()) return cached.value;

  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: serviceAccountAssertion(key, auth),
  });
  const fetcher = guardedFetch({ allowPrivateAddresses, timeoutMs: 30_000 });
  const response = await fetcher(key.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const text = await response.text();
  if (response.status >= 400) {
    const code = oauthErrorCode(text);
    const failure = tokenFailure(response.status);
    const after = failure === 'throttled' ? retryAfterMs(response.headers) : undefined;
    throw new TokenRequestError(
      `Google token endpoint answered HTTP ${response.status}${code ? ` (${code})` : ''} for service account ${key.clientEmail}.` +
        nextStep(code, key, auth),
      failure,
      after,
    );
  }

  let body: { access_token?: unknown; expires_in?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    body = {};
  }
  if (typeof body.access_token !== 'string' || body.access_token === '') {
    throw new TokenRequestError(
      `Google token endpoint returned no access token for service account ${key.clientEmail}.`,
      'transient',
    );
  }
  const lifetime = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
  tokens.set(cacheKey, { value: body.access_token, expiresAt: Date.now() + lifetime * 1000 });
  return body.access_token;
}
