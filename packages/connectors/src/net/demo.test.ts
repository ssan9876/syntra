import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOutboundDemoMode } from './demo.js';
import { guardedFetch } from './guarded-fetch.js';
import { fetchExternalDocument } from './outbound.js';
import { readRetry } from './retry.js';
import { targetConnectorFor } from '../registry.js';
import { ldapConnector } from '../ldap/connector.js';
import { sftpDelimitedConnector } from '../person/sftp/connector.js';
import { forgetEntraTokens } from '../entra/graph.js';

/**
 * Demo mode (`SYNTRA_DEMO=1`) refuses every outbound path a visitor can point
 * somewhere, and the same path connects when it is off.
 *
 * The far end is a bare TCP listener that counts connections and hangs up.
 * Every protocol here (HTTP, LDAP, SSH) fails against it, which is fine: the
 * question is only whether a socket was opened. Every config allows private
 * addresses, so the refusal seen in demo mode is the demo switch and not the
 * private-address guard.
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
  vi.spyOn(readRetry, 'sleep').mockResolvedValue(undefined);
  vi.stubEnv('OUTBOUND_ALLOW_PRIVATE', 'true');
});

afterEach(async () => {
  setOutboundDemoMode(false);
  forgetEntraTokens();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const REFUSED = /refused: outbound connections are off in this demo/;

/** The error's message, its causes' messages, or a connection test's message. */
function said(outcome: unknown): string {
  const parts: string[] = [];
  let current: unknown = outcome;
  while (current) {
    if (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    } else if (typeof current === 'object' && 'message' in current) {
      parts.push(String((current as { message: unknown }).message));
      current = null;
    } else {
      parts.push(String(current));
      current = null;
    }
  }
  return parts.join(' / ');
}

const settle = (run: () => Promise<unknown>) => run().catch((cause: unknown) => cause);

const base = () => `http://127.0.0.1:${port}`;

/** Each path, as the product reaches it. */
const PATHS: { name: string; run: () => Promise<unknown> }[] = [
  {
    name: 'guardedFetch (webhooks, audit streams, back-channel logout, upstream OIDC, updates)',
    run: () => guardedFetch({ allowPrivateAddresses: true, timeoutMs: 2000 })(`${base()}/hook`, { method: 'POST', body: '{}' }),
  },
  {
    name: 'fetchExternalDocument (SAML and federation metadata)',
    run: () => fetchExternalDocument(`${base()}/metadata`, { allowPrivateAddresses: true, timeoutMs: 2000 }),
  },
  {
    name: 'SCIM target connection test',
    run: () =>
      targetConnectorFor('scim2').test({
        baseUrl: `${base()}/scim/v2`,
        bindPassword: 'scim-token',
        allowPrivateAddresses: true,
        timeoutMs: 2000,
      } as never),
  },
  {
    name: 'REST (httpJson) target connection test',
    run: () =>
      targetConnectorFor('httpJson').test({
        document: {
          name: 'Demo REST',
          version: 1,
          baseUrl: `${base()}/api`,
          allowPrivateAddresses: true,
          timeoutMs: 2000,
          auth: { type: 'bearer' },
          account: { list: { path: '/users', itemsAt: 'items' }, anchorAt: 'id', fields: {} },
        },
        bindPassword: 'rest-token',
      } as never),
  },
  {
    name: 'Entra ID target connection test',
    run: () =>
      targetConnectorFor('entraId').test({
        tenantId: 'contoso.example',
        clientId: '11111111-2222-3333-4444-555555555555',
        graphBaseUrl: `${base()}/v1.0`,
        tokenUrl: `${base()}/token`,
        allowPrivateAddresses: true,
        bindPassword: 'entra-secret',
      } as never),
  },
  {
    name: 'Remote connector service target connection test',
    run: () =>
      targetConnectorFor('remote').test({
        baseUrl: base(),
        bindPassword: 'remote-target-shared-secret-0123456789',
        allowPrivateAddresses: true,
        timeoutMs: 2000,
      } as never),
  },
  {
    name: 'Active Directory target connection test',
    run: () =>
      targetConnectorFor('activeDirectory').test({
        url: `ldaps://127.0.0.1:${port}`,
        tlsMode: 'ldaps',
        rejectUnauthorized: false,
        bindDn: 'CN=svc,DC=acme,DC=test',
        bindPassword: 'ad-secret',
        baseDn: 'DC=acme,DC=test',
        entitlementSearchBase: 'DC=acme,DC=test',
        archiveContainer: 'OU=Archive,DC=acme,DC=test',
        connectTimeoutMs: 2000,
        timeoutMs: 2000,
      } as never),
  },
  {
    name: 'LDAP directory source connection test',
    run: () =>
      ldapConnector.test({
        url: `ldap://127.0.0.1:${port}`,
        tlsMode: 'plain',
        bindDn: 'cn=svc,dc=acme,dc=test',
        bindPassword: 'ldap-secret',
        userSearchBase: 'dc=acme,dc=test',
        groupSearchBase: 'dc=acme,dc=test',
        connectTimeoutMs: 2000,
        timeoutMs: 2000,
      } as never),
  },
  {
    name: 'SFTP HR import connection test',
    run: () =>
      sftpDelimitedConnector.test({
        host: '127.0.0.1',
        port,
        username: 'hr',
        password: 'sftp-secret',
        remotePath: '/export/people.csv',
        delimiter: ',',
        quoteChar: '"',
        encoding: 'utf8',
        hasHeaderRow: true,
        maxBytes: 1_000_000,
        maxRows: 1000,
        connectTimeoutMs: 2000,
        timeoutMs: 2000,
      } as never),
  },
];

describe('demo mode outbound refusal', () => {
  for (const path of PATHS) {
    describe(path.name, () => {
      it('is refused in demo mode, before a socket is opened', async () => {
        setOutboundDemoMode(true);
        const outcome = await settle(path.run);
        expect(said(outcome)).toMatch(REFUSED);
        expect(said(outcome)).toContain('127.0.0.1');
        expect(connections).toBe(0);
      });

      it('connects when demo mode is off', async () => {
        setOutboundDemoMode(false);
        const outcome = await settle(path.run);
        expect(said(outcome)).not.toMatch(REFUSED);
        expect(connections).toBeGreaterThan(0);
      });
    });
  }
});
