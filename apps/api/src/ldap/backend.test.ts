import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, InsufficientAccessError, InvalidCredentialsError, NoSuchObjectError } from 'ldapts';
import type { AuthorizeRequest, AuthorizeResult, LdapDirectorySnapshot } from '@syntra/core';
import { LdapServer } from '@syntra/protocols/ldap';
import { testTlsMaterial } from '@syntra/protocols/ldap/test-tls';
import { LdapAppRouter } from './app-router.js';
import { createLdapBackend, type LdapBackendDeps, type LdapIdentity } from './backend.js';
import type { RateLimitCounter } from '../plugins/rate-limit-store.js';

/**
 * The listener over the Syntra backend, with `authorize()` and the database
 * replaced by fakes. What this proves is the wiring: which application a DN
 * reaches, what a refusal looks like on the wire, and that a bound
 * connection sees only its own application's tree. The DB-backed suite
 * (`ldap.db.test.ts`) proves the same against the real chokepoint.
 */

const ACME = { tenantId: 'tenant-acme', applicationId: 'app-acme', baseDn: 'dc=acme,dc=syntra', baseDnNormalized: 'dc=acme,dc=syntra' };
const GLOBEX = { tenantId: 'tenant-globex', applicationId: 'app-globex', baseDn: 'dc=globex,dc=syntra', baseDnNormalized: 'dc=globex,dc=syntra' };

const snapshot = (route: typeof ACME, login: string): LdapDirectorySnapshot => ({
  applicationId: route.applicationId,
  baseDn: route.baseDn,
  attributeMapping: { cn: 'displayName', sn: 'familyName', mail: 'email' },
  people: [
    { userId: `${login}-id`, login, email: `${login}@x.test`, displayName: login, givenName: login, familyName: login, externalId: null, groupIds: [] },
  ],
  groups: [],
});

const calls: AuthorizeRequest[] = [];
const logs: { fields: Record<string, unknown>; message: string }[] = [];
let valid = true;
let hits = 0;

const fakeAuthorize = async (tenantId: string, request: AuthorizeRequest): Promise<AuthorizeResult> => {
  calls.push(request);
  if (request.kind !== 'ldap_bind') throw new Error('unexpected');
  const ok =
    (tenantId === ACME.tenantId && request.login === 'jane' && request.password === 'acme-pw') ||
    (tenantId === GLOBEX.tenantId && request.login === 'bob' && request.password === 'globex-pw') ||
    (tenantId === ACME.tenantId && request.login === 'svc' && request.accountKind === 'service' && request.password === 'svc-pw') ||
    (tenantId === ACME.tenantId && request.login === 'ghost' && request.password === 'ghost-pw');
  if (request.login === 'unassigned') return { status: 'deny', reason: 'not_assigned' };
  if (request.login === 'throttled') return { status: 'deny', reason: 'throttled' };
  if (request.login === 'flocked') return { status: 'deny', reason: 'factor_locked' };
  if (!ok) return { status: 'deny', reason: 'invalid_credentials' };
  return {
    status: 'allow',
    userId: `${request.login}-id`,
    mayElevate: false,
    applicationId: request.applicationId,
    scope: 'portal',
    satisfiedFactor: null,
    appPasswordId: `${request.login}-app-password`,
  };
};

const counter: RateLimitCounter = {
  async hit() {
    hits += 1;
    return { hits, ttlMs: 60_000 };
  },
  async sweep() {
    return 0;
  },
};

const deps: LdapBackendDeps = {
  router: new LdapAppRouter(async () => [ACME, GLOBEX]),
  authorize: fakeAuthorize,
  loadSnapshot: async (tenantId) => (tenantId === ACME.tenantId ? snapshot(ACME, 'jane') : snapshot(GLOBEX, 'bob')),
  credentialLive: async () => valid,
  lookupUser: async (_tenantId, login) => ({ id: `${login}-id`, personId: `${login}-person` }),
  rateLimit: counter,
  limits: { perAddress: 1000, perTenant: 1000 },
  log: (_level, fields, message) => logs.push({ fields, message }),
};

let server: LdapServer<LdapIdentity>;
let port: number;

beforeAll(async () => {
  server = new LdapServer({ backend: createLdapBackend(deps), tls: await testTlsMaterial() });
  port = await server.listenTls(0, '127.0.0.1');
});
afterAll(() => server.close());

const client = () => new Client({ url: `ldaps://127.0.0.1:${port}`, tlsOptions: { rejectUnauthorized: false }, timeout: 5000 });

describe('LDAP backend', () => {
  it('binds a person through authorize() with the application the DN names', async () => {
    const c = client();
    await c.bind('uid=jane,ou=people,dc=acme,dc=syntra', 'acme-pw');
    expect(calls.at(-1)).toEqual({
      kind: 'ldap_bind',
      login: 'jane',
      password: 'acme-pw',
      applicationId: 'app-acme',
      accountKind: 'person',
      sourceIp: '127.0.0.1',
    });
    await c.unbind();
  });

  it('binds a service account from ou=services', async () => {
    const c = client();
    await c.bind('uid=svc,ou=services,dc=acme,dc=syntra', 'svc-pw');
    const { searchEntries } = await c.search('ou=people,dc=acme,dc=syntra', { filter: '(uid=*)' });
    expect(searchEntries.map((e) => e.uid)).toEqual(['jane']);
    await c.unbind();
  });

  it('answers every refusal as invalid credentials, and logs the cause with ids', async () => {
    const c = client();
    await expect(c.bind('uid=unassigned,ou=people,dc=acme,dc=syntra', 'acme-pw')).rejects.toBeInstanceOf(InvalidCredentialsError);
    expect(logs.at(-1)).toMatchObject({
      message: 'ldap bind failed: person is not assigned to the application',
      fields: { tenantId: 'tenant-acme', applicationId: 'app-acme', personId: 'unassigned-person' },
    });
    await expect(c.bind('uid=nobody,ou=people,dc=nowhere,dc=syntra', 'x')).rejects.toBeInstanceOf(InvalidCredentialsError);
    expect(logs.at(-1)?.message).toBe('ldap bind failed: DN names no LDAP application');
    await c.unbind();
  });

  it("tenant A's credentials do not reach tenant B, and A's connection cannot see B", async () => {
    const c = client();
    // Jane's password is Acme's; under Globex's base DN it is refused.
    await expect(c.bind('uid=jane,ou=people,dc=globex,dc=syntra', 'acme-pw')).rejects.toBeInstanceOf(InvalidCredentialsError);
    await c.bind('uid=jane,ou=people,dc=acme,dc=syntra', 'acme-pw');
    await expect(c.search('dc=globex,dc=syntra', {})).rejects.toBeInstanceOf(NoSuchObjectError);
    const { searchEntries } = await c.search('', { scope: 'base', attributes: ['namingContexts'] });
    expect(searchEntries[0]!.namingContexts).toBe('dc=acme,dc=syntra');
    await c.unbind();
  });

  it('refuses the next search and closes the connection once the credential stops working', async () => {
    const c = client();
    await c.bind('uid=jane,ou=people,dc=acme,dc=syntra', 'acme-pw');
    await c.search('dc=acme,dc=syntra', { scope: 'base' });
    valid = false;
    try {
      await expect(c.search('dc=acme,dc=syntra', { scope: 'base' })).rejects.toBeInstanceOf(InsufficientAccessError);
      expect(logs.at(-1)?.message).toBe('ldap search refused: credential revoked, expired or its login deactivated');
      // The connection is gone: the next operation does not reach a bound session.
      await expect(c.search('dc=acme,dc=syntra', { scope: 'base' })).rejects.toThrow();
    } finally {
      valid = true;
    }
    await c.unbind().catch(() => undefined);
  });

  it('refuses a bound person the application snapshot no longer lists', async () => {
    const c = client();
    await c.bind('uid=ghost,ou=people,dc=acme,dc=syntra', 'ghost-pw');
    await expect(c.search('dc=acme,dc=syntra', { scope: 'base' })).rejects.toBeInstanceOf(InsufficientAccessError);
    expect(logs.at(-1)?.message).toBe('ldap search refused: person no longer assigned to the application');
    await c.unbind().catch(() => undefined);
  });

  it('answers a primary-password bind refused for a factor lock as invalid credentials, and logs why', async () => {
    const c = client();
    await expect(c.bind('uid=flocked,ou=people,dc=acme,dc=syntra', 'x')).rejects.toBeInstanceOf(InvalidCredentialsError);
    expect(logs.at(-1)?.message).toBe('ldap bind failed: second-factor verification is locked, primary password refused');
    await c.unbind();
  });

  it('answers a throttled bind with busy', async () => {
    const c = client();
    await expect(c.bind('uid=throttled,ou=people,dc=acme,dc=syntra', 'x')).rejects.toMatchObject({ code: 51 });
    expect(logs.at(-1)?.message).toBe('ldap bind failed: too many failed binds for this login or address');
    await c.unbind();
  });

  it('refuses with busy past the rate limit', async () => {
    const limited = new LdapServer({
      backend: createLdapBackend({ ...deps, limits: { perAddress: 0, perTenant: 1000 } }),
      requireTlsForBind: false,
    });
    const p = await limited.listenPlain(0, '127.0.0.1');
    const c = new Client({ url: `ldap://127.0.0.1:${p}`, timeout: 5000 });
    await expect(c.bind('uid=jane,ou=people,dc=acme,dc=syntra', 'acme-pw')).rejects.toMatchObject({ code: 51 });
    await c.unbind();
    await limited.close();
  });
});
