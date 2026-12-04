import type * as dns from 'node:dns/promises';

/**
 * A `node:dns/promises` whose `lookup` answers from a fixed table, for tests
 * that stub a directory client and so have no real host to resolve. The
 * outbound address check still runs against the answer.
 *
 *   vi.mock('node:dns/promises', async (importOriginal) =>
 *     (await import('../testing/stub-dns.js')).stubDns(await importOriginal(), {
 *       'dc.acme.test': [{ address: '10.0.0.5', family: 4 }],
 *     }),
 *   );
 *
 * A name not in the table fails as an unknown host does.
 */
export function stubDns(
  actual: typeof dns,
  answers: Record<string, { address: string; family: number }[]>,
): typeof dns {
  const lookup = (async (host: string) => {
    const answer = answers[host];
    if (!answer) {
      throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    }
    return answer;
  }) as unknown as typeof dns.lookup;
  return { ...actual, lookup, default: { ...actual, lookup } } as typeof dns;
}
