import type { WriteFailure } from '../types.js';

/**
 * A credential that could not be turned into an access token: a token
 * endpoint that refused, or a credential that is not the shape the document's
 * `auth` needs.
 *
 * Carries its classification, because a thrown error out of a write is
 * otherwise read as `transient` (`safeWrite`) and retried. A refused grant or
 * a malformed key is the same on every attempt; an outage at the token
 * endpoint is not.
 */
export class TokenRequestError extends Error {
  constructor(
    message: string,
    readonly failure: WriteFailure,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'TokenRequestError';
  }
}

/**
 * How a token endpoint's status is classified. 400, 401 and 403 are a refused
 * credential or grant (RFC 6749 section 5.2) and are not retried; 429 is
 * throttled; 5xx is transient. Anything else is `rejected`.
 */
export function tokenFailure(status: number): WriteFailure {
  if (status === 400 || status === 401 || status === 403) return 'unauthorized';
  if (status === 429) return 'throttled';
  if (status >= 500) return 'transient';
  return 'rejected';
}
