import { createHash } from 'node:crypto';
import { open, type FileHandle } from 'node:fs/promises';
import { DemoOutboundRefusedError, guardedFetch } from '@syntra/connectors';

/**
 * Whether a password appears in a known breach list.
 *
 * Two ways to ask, chosen per tenant:
 *
 *  - `online`: the Have I Been Pwned range API. Only the first five hex
 *    characters of the password's SHA-1 leave the process (k-anonymity), and
 *    `Add-Padding` makes every answer the same size on the wire.
 *  - `offline`: the same list as a file on this machine, named by
 *    `BREACHED_PASSWORDS_FILE`, searched without reading it into memory.
 *
 * NOTHING HERE MAY BE LOGGED OR STORED: not the password, not its SHA-1, not
 * the five-character prefix. Every failure is reduced to a `BreachCheckCause`
 * before it leaves this module, because the errors underneath carry the
 * request URL, and the URL carries the prefix.
 */
export type BreachCheckMode = 'online' | 'offline';

export type BreachCheckCause =
  /** `BREACHED_PASSWORDS_FILE` is not set. */
  | 'file_not_configured'
  /** The file is missing or cannot be opened. */
  | 'file_unreadable'
  /** The file is not the "ordered by hash" SHA-1 text format. */
  | 'file_format'
  /** Demo mode refuses every outbound connection. */
  | 'demo_mode'
  | 'timeout'
  | 'network'
  /** The service answered, but not with a range. */
  | 'bad_response';

export type BreachCheckResult =
  | { status: 'clear' }
  | { status: 'breached' }
  | { status: 'unavailable'; cause: BreachCheckCause };

/** The subset of `fetch` the range query needs. Tests supply their own. */
export type BreachFetch = (
  url: string,
  init: { headers: Record<string, string> },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export const HIBP_RANGE_URL = 'https://api.pwnedpasswords.com/range/';

/**
 * Short on purpose. A person is waiting on a form, and the tenant has already
 * said what happens when the answer does not come.
 */
const ONLINE_TIMEOUT_MS = 3_000;
const ONLINE_DEADLINE_MS = 5_000;

const defaultFetch: BreachFetch = guardedFetch({
  timeoutMs: ONLINE_TIMEOUT_MS,
  deadlineMs: ONLINE_DEADLINE_MS,
  // About 40 KB padded. Anything far past that is not a range answer.
  maxBytes: 262_144,
  hidePathInErrors: true,
}) as unknown as BreachFetch;

// Process-wide, like demo mode: the password functions are reached from many
// routes, and a file path each caller had to remember to pass is a check one
// of them would skip.
let filePath: string | null = null;
let fetchOverride: BreachFetch | null = null;

/** Set once at startup from `Config.breachedPasswordsFile`. */
export function setBreachedPasswordsFile(path: string | null): void {
  filePath = path;
}

export function breachedPasswordsFile(): string | null {
  return filePath;
}

/** Test seam: replaces the guarded fetch. `null` restores it. */
export function setBreachedPasswordsFetch(fetcher: BreachFetch | null): void {
  fetchOverride = fetcher;
}

const HEX40 = /^[0-9A-F]{40}$/;

function sha1Hex(password: string): string {
  return createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
}

export async function checkBreachedPassword(
  mode: BreachCheckMode,
  password: string,
): Promise<BreachCheckResult> {
  const hash = sha1Hex(password);
  try {
    const found =
      mode === 'online' ? await inRange(hash) : await inFile(hash);
    return { status: found ? 'breached' : 'clear' };
  } catch (cause) {
    return { status: 'unavailable', cause: causeOf(cause, mode) };
  }
}

class BreachCheckError extends Error {
  constructor(readonly kind: BreachCheckCause) {
    // The cause is the whole message. Nothing from the request is carried.
    super(kind);
    this.name = 'BreachCheckError';
  }
}

function causeOf(error: unknown, mode: BreachCheckMode): BreachCheckCause {
  if (error instanceof BreachCheckError) return error.kind;
  if (mode === 'offline') return 'file_unreadable';
  if (error instanceof DemoOutboundRefusedError) return 'demo_mode';
  const code = (error as { code?: unknown } | null)?.code;
  const name = (error as { name?: unknown } | null)?.name;
  if (code === 'ETIMEDOUT' || name === 'TimeoutError' || name === 'AbortError') return 'timeout';
  return 'network';
}

// ---------------------------------------------------------------------------
// Online: the range API
// ---------------------------------------------------------------------------

async function inRange(hash: string): Promise<boolean> {
  const prefix = hash.slice(0, 5);
  const suffix = hash.slice(5);
  const send = fetchOverride ?? defaultFetch;
  const response = await send(`${HIBP_RANGE_URL}${prefix}`, {
    headers: { 'add-padding': 'true', 'user-agent': 'syntra' },
  });
  if (!response.ok) throw new BreachCheckError('bad_response');

  const body = await response.text();
  let lines = 0;
  for (const raw of body.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const colon = line.indexOf(':');
    if (colon !== 35) throw new BreachCheckError('bad_response');
    lines += 1;
    const count = line.slice(36);
    if (!/^\d+$/.test(count)) throw new BreachCheckError('bad_response');
    if (line.slice(0, 35).toUpperCase() !== suffix) continue;
    // Padding rows carry a count of zero and are not findings.
    return Number(count) > 0;
  }
  // A real answer is never empty: every prefix has hundreds of suffixes.
  if (lines === 0) throw new BreachCheckError('bad_response');
  return false;
}

// ---------------------------------------------------------------------------
// Offline: binary search over the "ordered by hash" file
// ---------------------------------------------------------------------------

/**
 * Longer than any line (`<40 hex>:<count>\r\n`), so one read from the middle
 * of a line reaches the end of it and the whole hash of the next.
 */
const WINDOW = 256;

async function inFile(hash: string): Promise<boolean> {
  if (filePath === null) throw new BreachCheckError('file_not_configured');
  let handle: FileHandle;
  try {
    handle = await open(filePath, 'r');
  } catch {
    throw new BreachCheckError('file_unreadable');
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) throw new BreachCheckError('file_format');
    return await searchFile(handle, size, hash);
  } finally {
    await handle.close();
  }
}

/**
 * The file is tens of gigabytes and its lines differ in length, so this
 * searches byte offsets: jump to the middle, skip to the next line start,
 * compare that line's hash. About 35 small reads for the full list.
 *
 * Invariant: if the hash is in the file, its line starts in `[lo, hi)`.
 */
async function searchFile(handle: FileHandle, size: number, hash: string): Promise<boolean> {
  const buffer = Buffer.alloc(WINDOW);
  let lo = 0;
  let hi = size;

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    // From one byte back, so a `mid` that is itself a line start is found.
    const from = mid === 0 ? 0 : mid - 1;
    const { bytesRead } = await handle.read(buffer, 0, WINDOW, from);
    const text = buffer.toString('latin1', 0, bytesRead);

    let start: number;
    if (mid === 0) {
      start = 0;
    } else {
      const newline = text.indexOf('\n');
      if (newline === -1) {
        // The last line with no newline after it, or not a text file at all.
        if (from + bytesRead < size) throw new BreachCheckError('file_format');
        hi = mid;
        continue;
      }
      start = from + newline + 1;
    }
    if (start >= hi) {
      hi = mid;
      continue;
    }

    const line = text.slice(start - from, start - from + 40).toUpperCase();
    if (!HEX40.test(line)) throw new BreachCheckError('file_format');
    const after = text.charAt(start - from + 40);
    if (after !== ':' && after !== '\r' && after !== '\n' && after !== '') {
      throw new BreachCheckError('file_format');
    }

    // A zero count is a padding row, as in the range API: not a finding.
    if (line === hash) return countAfter(text, start - from + 40) !== 0;
    if (line < hash) lo = start + 41;
    else hi = mid;
  }
  return false;
}

/**
 * The count after the hash at `at` (`:<digits>`), or null for a line with no
 * count at all, which is a hash list without counts and still a finding.
 */
function countAfter(text: string, at: number): number | null {
  if (text.charAt(at) !== ':') return null;
  const digits = /^\d+/.exec(text.slice(at + 1));
  if (!digits) throw new BreachCheckError('file_format');
  return Number(digits[0]);
}
