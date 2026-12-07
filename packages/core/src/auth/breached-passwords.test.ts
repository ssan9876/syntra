import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setOutboundDemoMode } from '@syntra/connectors';
import {
  checkBreachedPassword,
  setBreachedPasswordsFetch,
  setBreachedPasswordsFile,
  type BreachFetch,
} from './breached-passwords.js';

const sha1 = (text: string) => createHash('sha1').update(text, 'utf8').digest('hex').toUpperCase();

const BREACHED = 'password123456';
const CLEAR = 'a completely different passphrase';

/** A range answer: the given suffixes, then padding rows with a count of zero. */
const rangeBody = (rows: [suffix: string, count: number][]) =>
  [...rows, ['0'.repeat(35), 0] as [string, number], ['F'.repeat(35), 0] as [string, number]]
    .map(([suffix, count]) => `${suffix}:${count}`)
    .join('\r\n');

interface Call {
  url: string;
  headers: Record<string, string>;
}

function fakeRange(rows: [string, number][], status = 200) {
  const calls: Call[] = [];
  const fetcher: BreachFetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    return { ok: status >= 200 && status < 300, status, text: async () => rangeBody(rows) };
  };
  setBreachedPasswordsFetch(fetcher);
  return calls;
}

afterEach(() => {
  setBreachedPasswordsFetch(null);
  setBreachedPasswordsFile(null);
  setOutboundDemoMode(false);
});

describe('online: the range API', () => {
  it('sends the first five characters of the SHA-1 and nothing else', async () => {
    const hash = sha1(BREACHED);
    const calls = fakeRange([[hash.slice(5), 42]]);

    expect(await checkBreachedPassword('online', BREACHED)).toEqual({ status: 'breached' });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`https://api.pwnedpasswords.com/range/${hash.slice(0, 5)}`);
    expect(calls[0]!.headers['add-padding']).toBe('true');
    const sent = JSON.stringify(calls[0]);
    expect(sent).not.toContain(hash.slice(5));
    expect(sent).not.toContain(BREACHED);
  });

  it('answers clear when the suffix is not in the range', async () => {
    fakeRange([[sha1('something else').slice(5), 9]]);
    expect(await checkBreachedPassword('online', CLEAR)).toEqual({ status: 'clear' });
  });

  it('matches a lower-case suffix', async () => {
    fakeRange([[sha1(BREACHED).slice(5).toLowerCase(), 3]]);
    expect(await checkBreachedPassword('online', BREACHED)).toEqual({ status: 'breached' });
  });

  it('does not count a padding row as a finding', async () => {
    fakeRange([[sha1(CLEAR).slice(5), 0]]);
    expect(await checkBreachedPassword('online', CLEAR)).toEqual({ status: 'clear' });
  });

  it('is unavailable when the service answers an error', async () => {
    fakeRange([], 503);
    expect(await checkBreachedPassword('online', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'bad_response',
    });
  });

  it('is unavailable when the answer is not a range', async () => {
    setBreachedPasswordsFetch(async () => ({
      ok: true,
      status: 200,
      text: async () => '<html>captive portal</html>',
    }));
    expect(await checkBreachedPassword('online', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'bad_response',
    });
  });

  it('reduces a network failure to a cause, without the URL', async () => {
    const hash = sha1(CLEAR);
    setBreachedPasswordsFetch(async (url) => {
      throw new Error(`${url} did not answer`);
    });
    const result = await checkBreachedPassword('online', CLEAR);
    expect(result).toEqual({ status: 'unavailable', cause: 'network' });
    expect(JSON.stringify(result)).not.toContain(hash.slice(0, 5));
  });

  it('reports a timeout as one', async () => {
    setBreachedPasswordsFetch(async () => {
      throw Object.assign(new Error('late'), { code: 'ETIMEDOUT' });
    });
    expect(await checkBreachedPassword('online', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'timeout',
    });
  });

  it('is refused in demo mode by the guarded fetch, before any lookup', async () => {
    // The real fetch, on purpose: demo mode refuses before a name is resolved.
    setOutboundDemoMode(true);
    expect(await checkBreachedPassword('online', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'demo_mode',
    });
  });
});

describe('offline: the ordered-by-hash file', () => {
  let dir: string;
  const listed = Array.from({ length: 500 }, (_, i) => `listed-password-${i}`);

  /** `HASH:COUNT` lines, sorted, with counts of different widths. */
  const lines = (passwords: string[]) =>
    passwords
      .map(sha1)
      .sort()
      .map((hash, i) => `${hash}:${10 ** (i % 7)}`);

  const write = async (name: string, content: string | Buffer) => {
    const path = join(dir, name);
    await writeFile(path, content);
    setBreachedPasswordsFile(path);
    return path;
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'syntra-breach-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const [label, eol, trailing] of [
    ['CRLF line endings', '\r\n', true],
    ['LF line endings', '\n', true],
    ['no newline after the last line', '\r\n', false],
  ] as const) {
    it(`finds every listed password and no other: ${label}`, async () => {
      await write('list.txt', lines(listed).join(eol) + (trailing ? eol : ''));

      for (const password of listed) {
        expect(await checkBreachedPassword('offline', password), password).toEqual({
          status: 'breached',
        });
      }
      for (let i = 0; i < 200; i += 1) {
        expect(await checkBreachedPassword('offline', `not-listed-${i}`)).toEqual({
          status: 'clear',
        });
      }
    });
  }

  it('reads a file of one line', async () => {
    await write('one.txt', `${sha1(BREACHED)}:7\r\n`);
    expect(await checkBreachedPassword('offline', BREACHED)).toEqual({ status: 'breached' });
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({ status: 'clear' });
  });

  it('reads lines that carry no count', async () => {
    await write('bare.txt', listed.map(sha1).sort().join('\n') + '\n');
    expect(await checkBreachedPassword('offline', listed[17]!)).toEqual({ status: 'breached' });
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({ status: 'clear' });
  });

  it('does not count a row with a count of zero as a finding', async () => {
    const rows = [...listed.slice(0, 50), CLEAR].map(sha1).sort();
    await write(
      'padded.txt',
      rows.map((hash) => `${hash}:${hash === sha1(CLEAR) ? 0 : 5}`).join('\r\n') + '\r\n',
    );
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({ status: 'clear' });
    expect(await checkBreachedPassword('offline', listed[3]!)).toEqual({ status: 'breached' });
  });

  it('is unavailable when no file is configured', async () => {
    setBreachedPasswordsFile(null);
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'file_not_configured',
    });
  });

  it('is unavailable when the file is missing', async () => {
    setBreachedPasswordsFile(join(dir, 'absent.txt'));
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'file_unreadable',
    });
  });

  it('is unavailable when the file is empty or not the hash format', async () => {
    await write('empty.txt', '');
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'file_format',
    });
    await write('ntlm.txt', Array.from({ length: 50 }, (_, i) => `${sha1(`n${i}`).slice(0, 32)}:3`).sort().join('\r\n'));
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'file_format',
    });
    await write('binary.bin', Buffer.alloc(4096, 0x41));
    expect(await checkBreachedPassword('offline', CLEAR)).toEqual({
      status: 'unavailable',
      cause: 'file_format',
    });
  });
});
