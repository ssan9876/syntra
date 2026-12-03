import { describe, expect, it, afterEach, vi } from 'vitest';
import { readRetry } from '../net/retry.js';
import { startFakeScimServer, type FakeScimServer } from '../testing/fake-scim-server.js';
import { scimTargetConnector } from './connector.js';
import { scimPaginate } from './client.js';
import { scim2TargetConfigSchema } from './config.js';
import { certifyTargetConnector } from '../testing/target-connector-certification.js';

let server: FakeScimServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('shared connector certification', () => {
  it('certifies the SCIM lifecycle against a disposable SCIM service', async () => {
    server = await startFakeScimServer({
      bearerToken: 'cert-token',
      groups: [{ id: 'g-cert', displayName: 'Certified users', members: [] }],
    });
    const config = {
      baseUrl: server.baseUrl,
      bearerToken: 'cert-token',
      pageSize: 2,
      allowPrivateAddresses: true,
    };

    const report = await certifyTargetConnector({
      name: 'SCIM 2.0',
      connector: scimTargetConnector,
      config,
      create: {
        op: 'create_account',
        actionId: 'cert-scim-create',
        correlationKey: 'connector.certification',
        attributes: { 'name.givenName': ['Connector'], 'name.familyName': ['Certification'], title: ['Tester'] },
        enabled: true,
        initialPassword: 'Initial-Passw0rd!',
      },
      update: (anchor) => ({
        op: 'update_account',
        actionId: 'cert-scim-update',
        anchor,
        attributes: { title: ['Verified Tester'] },
      }),
      disable: (anchor) => ({
        op: 'disable_account',
        actionId: 'cert-scim-disable',
        anchor,
        reason: 'connector certification',
      }),
      entitlement: {
        id: 'g-cert',
        grant: (anchor) => ({
          op: 'grant_entitlement',
          actionId: 'cert-scim-grant',
          anchor,
          entitlementId: 'g-cert',
        }),
        revoke: (anchor) => ({
          op: 'revoke_entitlement',
          actionId: 'cert-scim-revoke',
          anchor,
          entitlementId: 'g-cert',
        }),
      },
      missingAnchor: 'missing-scim-user',
      assertCreated: (observed) => {
        expect(observed.account?.attributes['name.givenName']).toEqual(['Connector']);
      },
      assertUpdated: (observed) => {
        expect(observed.account?.attributes.title).toEqual(['Verified Tester']);
      },
    });

    expect(report.checks).toContain('idempotent-create');
    expect(report.checks).toContain('revoke-read-back');
  });
});

describe('scimTargetConnector.test', () => {
  it('reports ok against a reachable, correctly authenticated server', async () => {
    server = await startFakeScimServer({ bearerToken: 'secret-token' });
    const result = await scimTargetConnector.test({
      baseUrl: server.baseUrl,
      bearerToken: 'secret-token',
      allowPrivateAddresses: true,
    });
    expect(result.ok).toBe(true);
  });

  it('reports not ok when the bearer token is wrong', async () => {
    server = await startFakeScimServer({ bearerToken: 'secret-token' });
    const result = await scimTargetConnector.test({
      baseUrl: server.baseUrl,
      bearerToken: 'wrong-token',
      allowPrivateAddresses: true,
    });
    expect(result.ok).toBe(false);
  });
});

describe('scimTargetConnector.discoverSchema', () => {
  it('falls back to the fixed core-schema attribute set when /Schemas is absent', async () => {
    server = await startFakeScimServer({ bearerToken: 't' });
    const result = await scimTargetConnector.discoverSchema({
      baseUrl: server.baseUrl,
      bearerToken: 't',
      allowPrivateAddresses: true,
    });
    expect(result.attributes).toContain('userName');
    expect(result.attributes).toContain('externalId');
  });
});

describe('scimTargetConnector.read', () => {
  it('pages through every user and reports it as a SourceRecord', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: Array.from({ length: 3 }, (_, i) => ({
        id: `u-${i}`,
        userName: `person${i}`,
        externalId: null,
        active: true,
      })),
    });
    const records = [];
    for await (const record of scimTargetConnector.read({
      baseUrl: server.baseUrl,
      bearerToken: 't',
      pageSize: 2,
      allowPrivateAddresses: true,
    })) {
      records.push(record);
    }
    expect(records).toHaveLength(3);
    expect(records[0]!.anchor).toBe('u-0');
    expect(records[0]!.objectType).toBe('user');
    expect(records[0]!.attributes.userName).toEqual(['person0']);
  });
});

describe('SCIM paging', () => {
  const users = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ id: `u-${i}`, userName: `person${i}`, externalId: null, active: true }));
  const read = async (config: Parameters<typeof scimTargetConnector.read>[0]) => {
    const out = [];
    for await (const record of scimTargetConnector.read(config)) out.push(record);
    return out;
  };

  it('reads every user from a server that returns fewer than count per page', async () => {
    server = await startFakeScimServer({ bearerToken: 't', users: users(7), maxPageSize: 2 });
    const records = await read({ baseUrl: server.baseUrl, bearerToken: 't', pageSize: 5, allowPrivateAddresses: true });
    expect(records.map((r) => r.anchor)).toEqual(users(7).map((u) => u.id));
  });

  it('reads an empty collection whose list response leaves Resources out', async () => {
    server = await startFakeScimServer({ bearerToken: 't', omitEmptyResources: true });
    const config = { baseUrl: server.baseUrl, bearerToken: 't', allowPrivateAddresses: true };
    expect(await read(config)).toEqual([]);
    const entitlements = [];
    for await (const e of scimTargetConnector.listEntitlements(config)) entitlements.push(e);
    expect(entitlements).toEqual([]);
  });

  it('creates on a server with no users whose list response leaves Resources out', async () => {
    server = await startFakeScimServer({ bearerToken: 't', omitEmptyResources: true });
    const result = await scimTargetConnector.write(
      { baseUrl: server.baseUrl, bearerToken: 't', allowPrivateAddresses: true },
      {
        op: 'create_account',
        actionId: 'a-1',
        correlationKey: 'jdoe',
        attributes: {},
        enabled: true,
        initialPassword: 'S3cret!-long',
      },
    );
    expect(result).toMatchObject({ ok: true });
  });

  it('finds a create collision past the first capped page', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [...users(5), { id: 'u-x', userName: 'jdoe', externalId: 'syntra-provision action=a-1', active: true }],
      maxPageSize: 2,
    });
    const result = await scimTargetConnector.write(
      { baseUrl: server.baseUrl, bearerToken: 't', pageSize: 100, allowPrivateAddresses: true },
      {
        op: 'create_account',
        actionId: 'a-1',
        correlationKey: 'jdoe',
        attributes: {},
        enabled: true,
        initialPassword: 'S3cret!-long',
      },
    );
    expect(result).toMatchObject({ ok: true, anchor: 'u-x' });
    expect(server.users.size).toBe(6);
  });
});

describe('SCIM requests', () => {
  const create = {
    op: 'create_account' as const,
    actionId: 'a-1',
    correlationKey: 'jdoe',
    attributes: {},
    enabled: true,
    initialPassword: 'Initial-Secret-42',
  };

  it('checks a create collision with a userName filter', async () => {
    server = await startFakeScimServer({ bearerToken: 't', users: [] });
    const config = { baseUrl: server.baseUrl, bearerToken: 't', allowPrivateAddresses: true };
    expect(await scimTargetConnector.write(config, { ...create, correlationKey: 'j"doe' })).toMatchObject({ ok: true });
    const lookup = decodeURIComponent(server.requests.find((r) => r.startsWith('GET'))!);
    expect(lookup).toContain('filter=userName eq "j\\"doe"');
  });

  it('falls back to a scan when the server refuses filters', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'u-1', userName: 'jdoe', externalId: 'syntra-provision action=a-1', active: true }],
      rejectFilters: true,
    });
    const config = { baseUrl: server.baseUrl, bearerToken: 't', allowPrivateAddresses: true };
    expect(await scimTargetConnector.write(config, create)).toMatchObject({ ok: true, anchor: 'u-1' });
    expect(server.users.size).toBe(1);
  });

  it('encodes an anchor as one path segment and escapes it in a member filter', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'a/b?c', userName: 'odd', externalId: null, active: true }],
      groups: [{ id: 'g 1', displayName: 'G', members: [{ value: 'a"b' }] }],
    });
    const config = { baseUrl: server.baseUrl, bearerToken: 't', allowPrivateAddresses: true };
    expect(
      await scimTargetConnector.write(config, { op: 'disable_account', actionId: 'a-2', anchor: 'a/b?c', reason: 'x' }),
    ).toMatchObject({ ok: true });
    expect(server.users.get('a/b?c')?.active).toBe(false);
    expect(server.requests).toContain('PATCH /Users/a%2Fb%3Fc');
    expect(
      await scimTargetConnector.write(config, {
        op: 'revoke_entitlement',
        actionId: 'a-3',
        anchor: 'a"b',
        entitlementId: 'g 1',
      }),
    ).toMatchObject({ ok: true });
    expect(server.groups.get('g 1')?.members).toEqual([]);
  });
});

describe('SCIM failures', () => {
  const answer = async (status: number, body: unknown, headers: Record<string, string> = {}) => {
    const { createServer } = await import('node:http');
    const http = createServer((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/scim+json' });
        res.end(JSON.stringify({ totalResults: 0, Resources: [] }));
        return;
      }
      res.writeHead(status, { 'content-type': 'application/scim+json', ...headers });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const port = (http.address() as { port: number }).port;
    server = {
      baseUrl: `http://127.0.0.1:${port}`,
      users: new Map(),
      groups: new Map(),
      requests: [],
      close: () => new Promise<void>((resolve) => http.close(() => resolve())),
    };
    return { baseUrl: server.baseUrl, bearerToken: 'bearer-token-1', allowPrivateAddresses: true };
  };

  it('classifies 429 as throttled and carries Retry-After', async () => {
    const config = await answer(429, { detail: 'slow down' }, { 'retry-after': '7' });
    const result = await scimTargetConnector.write(config, {
      op: 'enable_account',
      actionId: 'a-1',
      anchor: 'u-1',
    });
    expect(result).toMatchObject({ ok: false, failure: 'throttled', retryAfterMs: 7000 });
  });

  it('removes the initial password and the token from a server message', async () => {
    const config = await answer(400, { detail: 'password Initial-Secret-42 rejected for bearer-token-1' });
    const result = await scimTargetConnector.write(config, {
      op: 'create_account',
      actionId: 'a-1',
      correlationKey: 'jdoe',
      attributes: {},
      enabled: true,
      initialPassword: 'Initial-Secret-42',
    });
    expect(result).toMatchObject({ ok: false, failure: 'rejected' });
    expect(result.message).toContain('HTTP 400');
    expect(result.message).not.toContain('Initial-Secret-42');
    expect(result.message).not.toContain('bearer-token-1');
  });
});

describe('SCIM read retry', () => {
  it('asks again for a page the server answered 503 or 429', async () => {
    const waits: number[] = [];
    const sleep = vi.spyOn(readRetry, 'sleep').mockImplementation(async (ms) => {
      waits.push(ms);
    });
    const { createServer } = await import('node:http');
    const answers = [503, 429, 200];
    const http = createServer((_req, res) => {
      const status = answers.shift() ?? 200;
      res.writeHead(status, { 'content-type': 'application/scim+json', ...(status === 429 ? { 'retry-after': '2' } : {}) });
      res.end(
        JSON.stringify(
          status === 200 ? { totalResults: 1, Resources: [{ id: 'u-1', userName: 'jdoe' }] } : { detail: 'busy' },
        ),
      );
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const port = (http.address() as { port: number }).port;
    try {
      const records = [];
      for await (const r of scimTargetConnector.read({
        baseUrl: `http://127.0.0.1:${port}`,
        bearerToken: 't',
        allowPrivateAddresses: true,
      })) {
        records.push(r);
      }
      expect(records.map((r) => r.anchor)).toEqual(['u-1']);
      expect(waits).toHaveLength(2);
      expect(waits[1]).toBe(2000);
    } finally {
      sleep.mockRestore();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });
});

describe('scimPaginate', () => {
  it('throws on a list response with no totalResults', async () => {
    const { createServer } = await import('node:http');
    const http = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/scim+json' });
      res.end(JSON.stringify({ Resources: [] }));
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const port = (http.address() as { port: number }).port;
    try {
      const config = { ...scim2TargetConfigSchema.parse({ baseUrl: `http://127.0.0.1:${port}`, allowPrivateAddresses: true }), bearerToken: 't' };
      const pages = scimPaginate(config, '/Users', 'reading');
      await expect((async () => {
        for await (const item of pages) void item;
      })()).rejects.toThrow(/no totalResults/);
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });
});

describe('scimTargetConnector.write — create, update, enable, disable', () => {
  const baseConfig = (s: FakeScimServer) => ({
    baseUrl: s.baseUrl,
    bearerToken: 't',
    userResourcePath: '/Users',
    groupResourcePath: '/Groups',
    pageSize: 200,
    connectTimeoutMs: 10_000,
    timeoutMs: 10_000,
    allowPrivateAddresses: true,
  });

  it('creates a user and returns its server-assigned id as the anchor', async () => {
    server = await startFakeScimServer({ bearerToken: 't' });
    const result = await scimTargetConnector.write(baseConfig(server), {
      op: 'create_account',
      actionId: 'action-1',
      correlationKey: 'jdoe',
      attributes: { 'name.givenName': ['Jane'], 'name.familyName': ['Doe'] },
      enabled: true,
      initialPassword: 'S3cret!',
    });
    expect(result.ok).toBe(true);
    expect(result.anchor).toBeDefined();
    const created = server.users.get(result.anchor!);
    expect(created?.userName).toBe('jdoe');
    expect(created?.externalId).toBe('syntra-provision action=action-1');
  });

  it('updates the complete managed attribute set on an existing user', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'u-1', userName: 'jdoe', externalId: null, active: true, title: 'old' }],
    });
    const result = await scimTargetConnector.write(baseConfig(server), {
      op: 'update_account',
      actionId: 'action-2',
      anchor: 'u-1',
      attributes: { title: ['new'] },
    });
    expect(result.ok).toBe(true);
    expect(server.users.get('u-1')?.title).toBe('new');
  });

  it('disables and re-enables a user by setting active', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'u-1', userName: 'jdoe', externalId: null, active: true }],
    });
    const disabled = await scimTargetConnector.write(baseConfig(server), {
      op: 'disable_account',
      actionId: 'action-3',
      anchor: 'u-1',
      reason: 'left the org',
    });
    expect(disabled.ok).toBe(true);
    expect(server.users.get('u-1')?.active).toBe(false);

    const enabled = await scimTargetConnector.write(baseConfig(server), {
      op: 'enable_account',
      actionId: 'action-4',
      anchor: 'u-1',
    });
    expect(enabled.ok).toBe(true);
    expect(server.users.get('u-1')?.active).toBe(true);
  });

  it('reports not_found when the anchor names no resource', async () => {
    server = await startFakeScimServer({ bearerToken: 't' });
    const result = await scimTargetConnector.write(baseConfig(server), {
      op: 'disable_account',
      actionId: 'action-5',
      anchor: 'no-such-id',
      reason: 'left the org',
    });
    expect(result.ok).toBe(false);
    expect(result.failure).toBe('not_found');
  });
});

describe('scimTargetConnector.write — rename, archive, entitlements', () => {
  const baseConfig = (s: FakeScimServer) => ({
    baseUrl: s.baseUrl,
    bearerToken: 't',
    userResourcePath: '/Users',
    groupResourcePath: '/Groups',
    pageSize: 200,
    connectTimeoutMs: 10_000,
    timeoutMs: 10_000,
    allowPrivateAddresses: true,
  });

  it('renames by replacing userName', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'u-1', userName: 'old-name', externalId: null, active: true }],
    });
    const result = await scimTargetConnector.write(baseConfig(server), {
      op: 'rename_account',
      actionId: 'action-1',
      anchor: 'u-1',
      correlationKey: 'new-name',
    });
    expect(result.ok).toBe(true);
    expect(server.users.get('u-1')?.userName).toBe('new-name');
  });

  it('refuses delete_account without a request, leaving the user in place', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'u-1', userName: 'jdoe', externalId: null, active: false }],
    });
    const result = await scimTargetConnector.write(baseConfig(server), {
      op: 'delete_account',
      actionId: 'action-9',
      anchor: 'u-1',
    });
    expect(result).toMatchObject({ ok: false, failure: 'rejected' });
    expect(result.message).toBe('Not deleted: SCIM targets do not delete accounts.');
    expect(server.users.has('u-1')).toBe(true);
  });

  it('archives by disabling and removing named group memberships, never deleting', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'u-1', userName: 'jdoe', externalId: null, active: true }],
      groups: [{ id: 'g-1', displayName: 'staff', members: [{ value: 'u-1' }, { value: 'u-2' }] }],
    });
    const result = await scimTargetConnector.write(baseConfig(server), {
      op: 'archive_account',
      actionId: 'action-2',
      anchor: 'u-1',
      entitlementDns: ['g-1'],
    });
    expect(result.ok).toBe(true);
    expect(server.users.get('u-1')?.active).toBe(false);
    expect(server.users.has('u-1')).toBe(true); // never deleted
    expect(server.groups.get('g-1')?.members).toEqual([{ value: 'u-2' }]);
  });

  it('grants and revokes group membership', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      users: [{ id: 'u-1', userName: 'jdoe', externalId: null, active: true }],
      groups: [{ id: 'g-1', displayName: 'staff', members: [] }],
    });
    const granted = await scimTargetConnector.write(baseConfig(server), {
      op: 'grant_entitlement',
      actionId: 'action-3',
      anchor: 'u-1',
      entitlementId: 'g-1',
    });
    expect(granted.ok).toBe(true);
    expect(server.groups.get('g-1')?.members).toEqual([{ value: 'u-1' }]);

    const revoked = await scimTargetConnector.write(baseConfig(server), {
      op: 'revoke_entitlement',
      actionId: 'action-4',
      anchor: 'u-1',
      entitlementId: 'g-1',
    });
    expect(revoked.ok).toBe(true);
    expect(server.groups.get('g-1')?.members).toEqual([]);
  });
});

describe('scimTargetConnector — entitlements and containers', () => {
  const baseConfig = (s: FakeScimServer) => ({
    baseUrl: s.baseUrl,
    bearerToken: 't',
    userResourcePath: '/Users',
    groupResourcePath: '/Groups',
    pageSize: 200,
    connectTimeoutMs: 10_000,
    timeoutMs: 10_000,
    allowPrivateAddresses: true,
  });

  it('lists every group as a discovered entitlement', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      groups: [{ id: 'g-1', displayName: 'staff', members: [] }],
    });
    const found = [];
    for await (const entitlement of scimTargetConnector.listEntitlements(baseConfig(server))) {
      found.push(entitlement);
    }
    expect(found).toEqual([{ externalId: 'g-1', dn: 'g-1', type: 'group', displayName: 'staff' }]);
  });

  it('has no containers to list — SCIM has no organizational-unit concept', async () => {
    server = await startFakeScimServer({ bearerToken: 't' });
    const found = [];
    for await (const container of scimTargetConnector.listContainers(baseConfig(server))) {
      found.push(container);
    }
    expect(found).toEqual([]);
    // And says so, declared: the run skips the container check rather than
    // dropping every person as `container_missing`.
    expect(scimTargetConnector.placesAccountsInContainers(baseConfig(server))).toBe(false);
  });

  it('authenticates with the vault credential core hands it as bindPassword', async () => {
    // What `targetWithCredential` builds: the stored config plus
    // `bindPassword`. Read as `bearerToken` only, it went out as
    // `Bearer undefined` and every request through a real run was a 401.
    server = await startFakeScimServer({ bearerToken: 'vault-token' });
    const { bearerToken: _unused, ...stored } = baseConfig(server);
    void _unused;
    const result = await scimTargetConnector.test({ ...stored, bindPassword: 'vault-token' } as never);
    expect(result.ok).toBe(true);
  });

  it('reads every member of one entitlement in full', async () => {
    server = await startFakeScimServer({
      bearerToken: 't',
      groups: [{ id: 'g-1', displayName: 'staff', members: [{ value: 'u-1' }, { value: 'u-2' }] }],
    });
    const members = await scimTargetConnector.readEntitlementMembers(baseConfig(server), 'g-1');
    expect(members).toEqual(['u-1', 'u-2']);
  });
});
