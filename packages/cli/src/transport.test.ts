import { rootCertificates } from 'node:tls';
import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Certificate checking cannot be switched off. Checked on the options handed
 * to `https.request`, so no certificate or key has to live in the repository.
 */
const calls: Record<string, unknown>[] = [];
vi.mock('node:https', () => ({
  request: (_url: URL, options: Record<string, unknown>) => {
    calls.push(options);
    const handlers: Record<string, (error: Error) => void> = {};
    const req = {
      on: (event: string, handler: (error: Error) => void) => {
        handlers[event] = handler;
        return req;
      },
      write: () => undefined,
      end: () => handlers.error?.(Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })),
      destroy: () => undefined,
    };
    return req;
  },
}));

const { createNodeTransport } = await import('./transport.js');

afterEach(() => {
  calls.length = 0;
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
});

describe('TLS', () => {
  it('always checks certificates, even with NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    const send = createNodeTransport({ timeoutMs: 1000 });
    await expect(send({ method: 'GET', url: 'https://syntra.example/api/admin/whoami', headers: {} })).rejects.toThrow(
      'TLS certificate of syntra.example was not accepted: unable to verify the first certificate. Pass --ca-file with the issuing CA\'s certificate.',
    );
    expect(calls[0]).toMatchObject({ rejectUnauthorized: true });
    expect(calls[0]).not.toHaveProperty('ca');
  });

  it('adds a --ca-file to the public roots rather than replacing them', async () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const send = createNodeTransport({ timeoutMs: 1000, ca: pem });
    await expect(send({ method: 'GET', url: 'https://syntra.example/', headers: {} })).rejects.toThrow();
    expect(calls[0]).toMatchObject({ rejectUnauthorized: true });
    expect(calls[0]!.ca).toEqual([...rootCertificates, pem]);
  });
});
