import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The outbound address check on LDAP and Active Directory connections.
 *
 * No directory and no network: name resolution and both socket factories are
 * stubbed, so these run anywhere. `connector.test.ts` covers a live server.
 */

type Answer = { address: string; family: number };

const stubs = vi.hoisted(() => ({
  answers: new Map<string, Answer[]>(),
  netCalls: [] as Record<string, unknown>[],
  tlsCalls: [] as Record<string, unknown>[],
}));

vi.mock('node:dns/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns/promises')>();
  const lookup = async (host: string) => {
    const answer = stubs.answers.get(host);
    if (!answer) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return answer;
  };
  return { ...actual, lookup, default: { ...actual, lookup } };
});

/**
 * A socket that fails as a refused connection would, on the next tick, for
 * whoever is listening. A test that calls a factory directly is not.
 */
function refusedSocket(): EventEmitter {
  const socket = Object.assign(new EventEmitter(), {
    connecting: true,
    end: () => undefined,
    destroy: () => undefined,
  });
  setImmediate(() => {
    if (socket.listenerCount('error') === 0) return;
    socket.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
  });
  return socket;
}

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  const connect = (options: Record<string, unknown>) => {
    stubs.netCalls.push(options);
    return refusedSocket();
  };
  return { ...actual, connect, default: { ...actual, connect } };
});

vi.mock('node:tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:tls')>();
  const connect = (options: Record<string, unknown>) => {
    stubs.tlsCalls.push(options);
    return refusedSocket();
  };
  return { ...actual, connect, default: { ...actual, connect } };
});

const { openBound, pinnedTransport } = await import('./connection.js');
const { adTargetConnector } = await import('../ad/connector.js');

const REFUSAL = (host: string) =>
  `${host} resolves to a private network address. Set OUTBOUND_ALLOW_PRIVATE=true to allow it.`;

const ldapConfig = (url: string) => ({
  url,
  bindDn: 'cn=svc,dc=corp,dc=test',
  bindPassword: 'secret',
  userSearchBase: 'dc=corp,dc=test',
  groupSearchBase: 'dc=corp,dc=test',
  userFilter: '(objectClass=person)',
  groupFilter: '(objectClass=group)',
  orgUnitFilter: '(objectClass=organizationalUnit)',
  anchorAttribute: 'objectGUID',
  noteAttribute: 'info',
  pageSize: 1000,
  tlsMode: url.startsWith('ldaps') ? ('ldaps' as const) : ('plain' as const),
  rejectUnauthorized: true,
  connectTimeoutMs: 1000,
  timeoutMs: 1000,
});

/** What a pinned `lookup` answers, in both the shapes Node asks for. */
function lookupAnswers(lookup: unknown): { one: unknown; all: unknown } {
  const fn = lookup as (
    host: string,
    options: { all?: boolean },
    callback: (err: unknown, address: unknown, family?: number) => void,
  ) => void;
  let one: unknown;
  let all: unknown;
  fn('ignored', {}, (_err, address, family) => (one = { address, family }));
  fn('ignored', { all: true }, (_err, addresses) => (all = addresses));
  return { one, all };
}

let previous: string | undefined;

beforeEach(() => {
  previous = process.env.OUTBOUND_ALLOW_PRIVATE;
  delete process.env.OUTBOUND_ALLOW_PRIVATE;
  stubs.answers.clear();
  stubs.netCalls.length = 0;
  stubs.tlsCalls.length = 0;
});

afterEach(() => {
  if (previous === undefined) delete process.env.OUTBOUND_ALLOW_PRIVATE;
  else process.env.OUTBOUND_ALLOW_PRIVATE = previous;
});

describe('LDAP connections', () => {
  it.each([
    ['loopback', '127.0.0.1', 4],
    ['IPv6 loopback', '::1', 6],
    ['link-local', '169.254.10.20', 4],
    ['the cloud metadata service', '169.254.169.254', 4],
    ['the IPv6 cloud metadata service', 'fd00:ec2::254', 6],
  ])('refuses a name that resolves to %s, before any socket opens', async (_label, address, family) => {
    stubs.answers.set('dc.corp.test', [{ address, family }]);

    await expect(
      openBound(ldapConfig('ldap://dc.corp.test:389'), 'cn=svc', 'secret'),
    ).rejects.toThrow(REFUSAL('dc.corp.test'));
    expect(stubs.netCalls).toHaveLength(0);
    expect(stubs.tlsCalls).toHaveLength(0);
  });

  it('refuses a literal loopback address in the URL', async () => {
    stubs.answers.set('127.0.0.1', [{ address: '127.0.0.1', family: 4 }]);
    await expect(
      openBound(ldapConfig('ldap://127.0.0.1:1389'), 'cn=svc', 'secret'),
    ).rejects.toThrow(REFUSAL('127.0.0.1'));
  });

  it('refuses a name that resolves to an allowed and a refused address', async () => {
    stubs.answers.set('dc.corp.test', [
      { address: '10.0.0.5', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    await expect(
      openBound(ldapConfig('ldap://dc.corp.test'), 'cn=svc', 'secret'),
    ).rejects.toThrow(REFUSAL('dc.corp.test'));
    expect(stubs.netCalls).toHaveLength(0);
  });

  it('connects to a private address by default, pinned to the address it checked', async () => {
    stubs.answers.set('dc.corp.test', [{ address: '10.0.0.5', family: 4 }]);

    await expect(
      openBound(ldapConfig('ldap://dc.corp.test:389'), 'cn=svc', 'secret'),
    ).rejects.toThrow(/ECONNREFUSED/);

    expect(stubs.netCalls).toHaveLength(1);
    const call = stubs.netCalls[0]!;
    expect(call).toMatchObject({ host: 'dc.corp.test', port: 389 });
    // A second answer from DNS cannot move the socket: the lookup it uses
    // answers with the checked address and nothing else.
    stubs.answers.set('dc.corp.test', [{ address: '169.254.169.254', family: 4 }]);
    expect(lookupAnswers(call.lookup)).toEqual({
      one: { address: '10.0.0.5', family: 4 },
      all: [{ address: '10.0.0.5', family: 4 }],
    });
  });

  it.each(['172.16.4.4', '192.168.1.10', '100.64.0.9', 'fd12:3456::10', '8.8.8.8'])(
    'allows %s by default',
    async (address) => {
      stubs.answers.set('dc.corp.test', [{ address, family: address.includes(':') ? 6 : 4 }]);
      await expect(pinnedTransport('ldap://dc.corp.test')).resolves.toBeDefined();
    },
  );

  it('allows loopback when OUTBOUND_ALLOW_PRIVATE=true', async () => {
    process.env.OUTBOUND_ALLOW_PRIVATE = 'true';
    stubs.answers.set('localhost', [{ address: '127.0.0.1', family: 4 }]);

    await expect(
      openBound(ldapConfig('ldap://localhost:1389'), 'cn=svc', 'secret'),
    ).rejects.toThrow(/ECONNREFUSED/);
    expect(stubs.netCalls).toHaveLength(1);
  });

  it('opens ldaps:// to the checked address and verifies TLS against the host name', async () => {
    stubs.answers.set('dc.corp.test', [{ address: '10.0.0.5', family: 4 }]);

    await expect(
      openBound(ldapConfig('ldaps://dc.corp.test:636'), 'cn=svc', 'secret'),
    ).rejects.toThrow(/ECONNREFUSED/);

    expect(stubs.netCalls).toHaveLength(0);
    expect(stubs.tlsCalls).toHaveLength(1);
    const call = stubs.tlsCalls[0]!;
    // `host` and `servername` are the name: Node sends it as SNI and checks
    // the certificate against it. Only `lookup` knows the address.
    expect(call).toMatchObject({
      host: 'dc.corp.test',
      servername: 'dc.corp.test',
      port: 636,
      rejectUnauthorized: true,
    });
    expect(lookupAnswers(call.lookup).one).toEqual({ address: '10.0.0.5', family: 4 });
  });

  it('names the host for the StartTLS upgrade too', async () => {
    stubs.answers.set('dc.corp.test', [{ address: '10.0.0.5', family: 4 }]);
    const transport = await pinnedTransport('ldap://dc.corp.test');
    const plaintext = { fake: 'socket' };

    // How ldapts calls it for StartTLS: one options object carrying the socket.
    (transport.createSecureConnection as unknown as (options: object) => unknown)({
      socket: plaintext,
      rejectUnauthorized: true,
    });

    expect(stubs.tlsCalls[0]).toMatchObject({
      socket: plaintext,
      servername: 'dc.corp.test',
      rejectUnauthorized: true,
    });
  });

  it('sends no server name for an address typed as a literal', async () => {
    stubs.answers.set('10.0.0.5', [{ address: '10.0.0.5', family: 4 }]);
    const transport = await pinnedTransport('ldaps://10.0.0.5');
    (transport.createSecureConnection as unknown as (p: number, h: string, o: object) => unknown)(
      636,
      '10.0.0.5',
      {},
    );
    expect(stubs.tlsCalls[0]).not.toHaveProperty('servername');
    expect(stubs.tlsCalls[0]).toMatchObject({ host: '10.0.0.5' });
  });
});

describe('Active Directory connections', () => {
  const adConfig = {
    url: 'ldaps://dc.corp.test:636',
    tlsMode: 'ldaps' as const,
    bindDn: 'CN=svc,DC=corp,DC=test',
    bindPassword: 'secret',
    baseDn: 'DC=corp,DC=test',
    entitlementSearchBase: 'DC=corp,DC=test',
    archiveContainer: 'OU=Archive,DC=corp,DC=test',
  };

  it('refuses a domain controller name that resolves to the metadata service', async () => {
    stubs.answers.set('dc.corp.test', [{ address: '169.254.169.254', family: 4 }]);

    const result = await adTargetConnector.test(adConfig);

    expect(result).toEqual({ ok: false, message: `Error: ${REFUSAL('dc.corp.test')}` });
    expect(stubs.tlsCalls).toHaveLength(0);
  });

  it('connects to a domain controller on a private address, pinned and verified by name', async () => {
    stubs.answers.set('dc.corp.test', [{ address: '10.0.0.5', family: 4 }]);

    const result = await adTargetConnector.test(adConfig);

    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/ECONNREFUSED/);
    expect(stubs.tlsCalls[0]).toMatchObject({ host: 'dc.corp.test', servername: 'dc.corp.test' });
    expect(lookupAnswers(stubs.tlsCalls[0]!.lookup).one).toEqual({ address: '10.0.0.5', family: 4 });
  });
});
