import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setOutboundDemoMode } from '@syntra/core';
import { upstreamOidcConfig } from './oidc-client.js';

/**
 * Demo mode (`SYNTRA_DEMO=1`) refuses upstream OIDC discovery: the issuer URL
 * is one an administrator typed. The far end counts connections.
 */

let server: Server;
let connections = 0;
let port = 0;

beforeEach(async () => {
  connections = 0;
  server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  setOutboundDemoMode(false);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function messages(cause: unknown): string {
  const parts: string[] = [];
  for (let current = cause; current instanceof Error; current = current.cause) parts.push(current.message);
  return parts.join(' / ');
}

const discover = () =>
  upstreamOidcConfig({ issuerUrl: `http://127.0.0.1:${port}`, clientId: 'demo' }, null, {
    allowPrivateAddresses: true,
  }).catch((cause: unknown) => cause);

const REFUSED = /refused: outbound connections are off in this demo/;

describe('upstream OIDC discovery in demo mode', () => {
  it('is refused in demo mode, before a socket is opened', async () => {
    setOutboundDemoMode(true);
    expect(messages(await discover())).toMatch(REFUSED);
    expect(connections).toBe(0);
  });

  it('connects when demo mode is off', async () => {
    setOutboundDemoMode(false);
    expect(messages(await discover())).not.toMatch(REFUSED);
    expect(connections).toBeGreaterThan(0);
  });
});
