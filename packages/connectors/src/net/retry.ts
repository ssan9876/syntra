/**
 * Retry for requests that change nothing: list pages, single reads, a Graph
 * `$batch` of reads.
 *
 * Writes are not retried here: `apply` retries a throttled or transient write
 * itself, with its own count. A read has nobody above it to do that, and one
 * throttled page out of forty would otherwise fail the whole run.
 */

/** How a read waits before it tries again. An object so a test can replace `sleep`. */
export const readRetry = {
  /** Attempts in all, the first included. */
  attempts: 4,
  /** The longest single wait, whatever `Retry-After` asks for. */
  maxWaitMs: 60_000,
  /** The first backoff; doubled on each attempt after it. */
  baseMs: 1000,
  sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  /**
   * Spreads a backoff between half and all of itself, so that workers
   * throttled together do not come back together. Never applied to a wait
   * the server asked for.
   */
  jitter: (ms: number) => Math.round(ms * (0.5 + Math.random() / 2)),
};

/** Node error codes of a request that may succeed if sent again. */
const TRANSPORT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * Whether a thrown error is a timeout or a dropped connection.
 *
 * Not a refused address, a refused redirect, an oversized answer or a name
 * that does not resolve: none of those changes on the next attempt.
 */
export function isTransportError(cause: unknown): boolean {
  if (!(cause instanceof Error)) return false;
  const code = (cause as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSPORT_CODES.has(code)) return true;
  return /\bsocket hang up\b|\bdid not answer in time\b/i.test(cause.message);
}

/** `Retry-After` in seconds or as an HTTP date, where the server sent one. */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** A 429 or a 5xx. */
export const throttledOrServerError = (status: number): boolean => status === 429 || status >= 500;

export interface RetryingGetOptions<T> {
  /** Whether an answer is worth asking for again. Default: 429 and 5xx. */
  retryable?: (response: T) => boolean;
  /** Whether a thrown error is worth another attempt. Default: `isTransportError`. */
  retryableError?: (cause: unknown) => boolean;
}

/**
 * `send`, tried again while it answers 429 or 5xx or throws a timeout or a
 * reset, up to `readRetry.attempts` times in all.
 *
 * Waits as long as `Retry-After` says (up to `maxWaitMs`), or 1, 2, 4 seconds
 * with jitter. The last answer is returned as it is, failure or not, and the
 * last thrown error is thrown.
 */
export async function retryingGet<T extends { status: number; headers: Headers }>(
  send: () => Promise<T>,
  options: RetryingGetOptions<T> = {},
): Promise<T> {
  const retryable = options.retryable ?? ((response: T) => throttledOrServerError(response.status));
  const retryableError = options.retryableError ?? isTransportError;
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= readRetry.attempts;
    const backoff = () =>
      Math.min(readRetry.jitter(readRetry.baseMs * 2 ** (attempt - 1)), readRetry.maxWaitMs);
    let response: T;
    try {
      response = await send();
    } catch (cause) {
      if (last || !retryableError(cause)) throw cause;
      await readRetry.sleep(backoff());
      continue;
    }
    if (last || !retryable(response)) return response;
    const asked = retryAfterMs(response.headers);
    await readRetry.sleep(asked === undefined ? backoff() : Math.min(asked, readRetry.maxWaitMs));
  }
}
