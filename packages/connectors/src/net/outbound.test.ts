import { describe, expect, it } from 'vitest';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  assertOutboundUrl,
  classifyAddress,
  fetchExternalDocument,
  resolveOutboundAddress,
} from './outbound.js';

describe('classifyAddress', () => {
  it('refuses loopback, link-local, private, unique-local and unspecified', () => {
    for (const address of [
      '127.0.0.1', '127.5.5.5', '::1',
      '169.254.169.254', 'fe80::1',
      '10.0.0.5', '172.16.0.1', '172.31.255.254', '192.168.1.1',
      'fc00::1', 'fd12::1',
      '0.0.0.0', '255.255.255.255', '224.0.0.1', '100.64.0.1',
    ]) {
      expect(classifyAddress(address)).toBe('blocked');
    }
  });

  it('refuses an IPv4-mapped IPv6 address that wraps a private one', () => {
    // ::ffff:10.0.0.1 IS 10.0.0.1. Measured: `ipaddr.parse` classifies all
    // three of these as `ipv4Mapped` and nothing more specific, so a
    // block-list naming only loopback, linkLocal and private lets every one of
    // them through. `ipaddr.process` unwraps them to their IPv4 form first —
    // verified to return loopback, private and linkLocal respectively — which
    // is why `classifyAddress` uses `process` and not `parse`.
    expect(classifyAddress('::ffff:127.0.0.1')).toBe('blocked');
    expect(classifyAddress('::ffff:10.0.0.1')).toBe('blocked');
    expect(classifyAddress('::ffff:169.254.169.254')).toBe('blocked');
  });

  it('allows ordinary public addresses', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
      expect(classifyAddress(address)).toBe('allowed');
    }
  });

  it('refuses special ranges a deny-list did not name', () => {
    // Documentation, benchmarking, reserved and the IPv6 transition ranges:
    // none is ordinary unicast, and none was on the old list.
    for (const address of [
      '192.0.2.1', '198.51.100.7', '203.0.113.5', '198.18.0.1', '240.0.0.1',
      '2001:db8::1', '2002:a9fe:a9fe::1', '2001::1', '64:ff9b::a9fe:a9fe', '100::1',
    ]) {
      expect(classifyAddress(address), address).toBe('blocked');
    }
  });

  it('refuses anything it cannot parse rather than allowing it', () => {
    expect(classifyAddress('not-an-address')).toBe('blocked');
    expect(classifyAddress('')).toBe('blocked');
  });
});

describe("classifyAddress in the 'directory' scope", () => {
  it('allows the private ranges a domain controller sits on, and public addresses', () => {
    for (const address of [
      '10.0.0.5', '172.16.0.1', '192.168.1.1', '100.64.0.1', 'fd12::1', '::ffff:10.0.0.1',
      '8.8.8.8', '2606:4700::1111',
    ]) {
      expect(classifyAddress(address, 'directory'), address).toBe('allowed');
    }
  });

  it('refuses loopback, link-local, metadata and the other special ranges', () => {
    for (const address of [
      '127.0.0.1', '::1', '::ffff:127.0.0.1',
      '169.254.1.1', '169.254.169.254', '::ffff:169.254.169.254', 'fe80::1',
      'fd00:ec2::254', 'fd00:ec2:0:0:0:0:0:254', '100.100.100.200',
      '0.0.0.0', '224.0.0.1', '192.0.2.1', '2001:db8::1', 'not-an-address',
    ]) {
      expect(classifyAddress(address, 'directory'), address).toBe('blocked');
    }
  });
});

describe('resolveOutboundAddress', () => {
  const answering =
    (...addresses: string[]) =>
    async () =>
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

  it('refuses a name when any one of its addresses is refused', async () => {
    await expect(
      resolveOutboundAddress('dc.corp.test', {
        scope: 'directory',
        resolve: answering('10.0.0.5', '127.0.0.1'),
      }),
    ).rejects.toThrow(
      'dc.corp.test resolves to a private network address. Set OUTBOUND_ALLOW_PRIVATE=true to allow it.',
    );
  });

  it('returns the first address when every one is allowed', async () => {
    await expect(
      resolveOutboundAddress('dc.corp.test', {
        scope: 'directory',
        resolve: answering('10.0.0.5', '10.0.0.6'),
      }),
    ).resolves.toEqual({ address: '10.0.0.5', family: 4 });
  });

  it('allows anything when private addresses are allowed', async () => {
    await expect(
      resolveOutboundAddress('localhost', { allowPrivateAddresses: true, resolve: answering('127.0.0.1') }),
    ).resolves.toEqual({ address: '127.0.0.1', family: 4 });
  });

  it('refuses a name with no address', async () => {
    await expect(resolveOutboundAddress('nowhere.test', { resolve: answering() })).rejects.toThrow(
      'nowhere.test resolves to no address',
    );
  });
});

describe('fetchExternalDocument', () => {
  let server: Server;

  const start = async (handler: RequestListener) => {
    server = createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const stop = () => new Promise<void>((r) => server.close(() => r()));

  it('refuses a loopback host by default, naming the host', async () => {
    const base = await start((_q, res) => res.end('should never be read'));
    try {
      await expect(fetchExternalDocument(`${base}/metadata`, {})).rejects.toThrow(
        /127\.0\.0\.1/,
      );
    } finally {
      await stop();
    }
  });

  it('fetches it when the deployment has allowed private addresses', async () => {
    const base = await start((_q, res) => {
      res.setHeader('content-type', 'application/xml');
      res.end('<EntityDescriptor/>');
    });
    try {
      const body = await fetchExternalDocument(`${base}/metadata`, {
        allowPrivateAddresses: true,
      });
      expect(body).toBe('<EntityDescriptor/>');
    } finally {
      await stop();
    }
  });

  it('refuses a redirect rather than following it', async () => {
    const base = await start((_q, res) => {
      res.statusCode = 302;
      res.setHeader('location', 'http://169.254.169.254/latest/meta-data/');
      res.end();
    });
    try {
      // A followed redirect is how a public hostname reaches a private one.
      await expect(
        fetchExternalDocument(`${base}/metadata`, { allowPrivateAddresses: true }),
      ).rejects.toThrow(/redirect/i);
    } finally {
      await stop();
    }
  });

  it('refuses a body past the ceiling', async () => {
    const base = await start((_q, res) => res.end('x'.repeat(200_000)));
    try {
      await expect(
        fetchExternalDocument(`${base}/metadata`, {
          allowPrivateAddresses: true, maxBytes: 1000,
        }),
      ).rejects.toThrow(/too large/i);
    } finally {
      await stop();
    }
  });

  it('refuses a scheme that is not http or https', async () => {
    await expect(fetchExternalDocument('file:///etc/passwd', {})).rejects.toThrow();
    await expect(fetchExternalDocument('gopher://x/', {})).rejects.toThrow();
  });
});

describe('assertOutboundUrl', () => {
  const resolvingTo = (...addresses: string[]) => async () => addresses;

  it('refuses a name that resolves privately, without naming the address', async () => {
    const refused = assertOutboundUrl('https://hooks.acme.test/x', { resolve: resolvingTo('8.8.8.8', '10.1.2.3') });
    await expect(refused).rejects.toThrow('hooks.acme.test resolves to a private network address.');
    await expect(refused).rejects.not.toThrow(/10\.1\.2\.3/);
  });

  it('allows a private name when the deployment allows it, and a public one always', async () => {
    await expect(
      assertOutboundUrl('https://hooks.acme.test/x', { allowPrivateAddresses: true, resolve: resolvingTo('10.1.2.3') }),
    ).resolves.toBeUndefined();
    await expect(assertOutboundUrl('https://hooks.acme.test/x', { resolve: resolvingTo('8.8.8.8') })).resolves.toBeUndefined();
  });

  it('refuses a credential in the URL and a scheme that is not http', async () => {
    await expect(assertOutboundUrl('https://u:p@hooks.acme.test/', { resolve: resolvingTo('8.8.8.8') })).rejects.toThrow(/credential/);
    await expect(assertOutboundUrl('ftp://hooks.acme.test/', {})).rejects.toThrow(/only http and https/);
  });
});

describe('the total deadline', () => {
  let server: Server;
  const stop = () =>
    new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    });

  it('ends a response that trickles in faster than the idle timeout', async () => {
    server = createServer((_q, res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write('x'), 20);
      res.on('close', () => clearInterval(drip));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const started = Date.now();
      await expect(
        fetchExternalDocument(`${base}/slow?key=secret-value-1`, {
          allowPrivateAddresses: true,
          timeoutMs: 200,
          deadlineMs: 300,
        }),
      ).rejects.toThrow(/^http:\/\/127\.0\.0\.1:\d+\/slow did not answer in time$/);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      await stop();
    }
  });
});
