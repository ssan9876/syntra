import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTenant } from '@syntra/db';
import {
  PERMISSIONS,
  addMember,
  addRule,
  assignRole,
  createGroup,
  createRole,
  createSession,
  createUser,
  ensureActiveKey,
  localMasterKeyProvider,
  syncUpstreamGroups,
} from '@syntra/core';
import { buildTestApp, TEST_HOST } from '../../test-support.js';

let ctx: Awaited<ReturnType<typeof buildTestApp>>;
let manager: string;
let reader: string;
let stub: Server | null = null;

/** An administrative session holding exactly these permissions. */
async function sessionWith(login: string, permissions: string[]): Promise<string> {
  return withTenant(ctx.tenantId, async (tx) => {
    const user = await createUser(tx, { login, email: `${login}@acme.test`, displayName: login });
    const role = await createRole(tx, `role-${login}`, permissions as never);
    await assignRole(tx, user.id, role.id);
    const session = await createSession(
      tx,
      { status: 'allow', userId: user.id, mayElevate: true, scope: 'admin', applicationId: null, satisfiedFactor: null },
      { ip: null, userAgent: null },
    );
    return `syntra_session=${session.token}`;
  });
}

const call = (
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  body?: unknown,
  cookie: string = manager,
) => {
  const headers = { host: TEST_HOST, cookie };
  return body === undefined
    ? ctx.app.inject({ method, url, headers })
    : ctx.app.inject({ method, url, headers, payload: body as object });
};

const OIDC = {
  slug: 'entra',
  name: 'Entra ID',
  protocol: 'oidc',
  issuerUrl: 'https://login.example.test/entra',
  clientId: 'syntra',
};

const create = async (body: Record<string, unknown> = OIDC) => {
  const res = await call('POST', '/api/admin/upstreams', body);
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; name: string };
};

const actions = async (targetId: string) =>
  (
    await withTenant(ctx.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { targetId }, orderBy: { sequence: 'asc' }, select: { action: true } }),
    )
  ).map((e) => e.action);

beforeEach(async () => {
  ctx = await buildTestApp();
  await ctx.app.ready();
  manager = await sessionWith('manager', [PERMISSIONS.ACCESS_READ, PERMISSIONS.ACCESS_MANAGE]);
  reader = await sessionWith('reader', [PERMISSIONS.ACCESS_READ]);
});

afterEach(async () => {
  if (stub) await new Promise<void>((resolve) => stub!.close(() => resolve()));
  stub = null;
  await ctx.app.close();
});

describe('upstream identity providers: administration', () => {
  it('creates a provider with just-in-time accounts OFF unless the body turns them on', async () => {
    const created = await call('POST', '/api/admin/upstreams', OIDC);
    expect(created.json()).toMatchObject({ createUsers: false, allowLoginAdoption: false });

    const on = await call('POST', '/api/admin/upstreams', { ...OIDC, createUsers: true });
    expect(on.json()).toMatchObject({ id: created.json().id, createUsers: true });
  });

  it('reads one provider with its counts, and never its secret', async () => {
    const { id } = await create({ ...OIDC, clientSecret: 'super-secret-value', enabled: false });
    const res = await call('GET', `/api/admin/upstreams/${id}`, undefined, reader);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      id,
      enabled: false,
      hasClientSecret: true,
      linkCount: 0,
      membershipCount: 0,
      routingRules: [],
      verifiedEmailDomains: expect.arrayContaining(['acme.test']),
      serviceProvider: {
        redirectUri: expect.stringMatching(/^https?:\/\/[^/]+\/federation\/oidc\/callback$/),
      },
    });
    expect(res.body).not.toContain('super-secret-value');
    expect(res.body).not.toContain('client_secret');

    expect(
      (await call('GET', '/api/admin/upstreams/00000000-0000-4000-8000-000000000000')).statusCode,
    ).toBe(404);
  });

  it('names the routing rules that send sign-ins to a provider', async () => {
    const { id } = await create();
    await withTenant(ctx.tenantId, (tx) =>
      addRule(tx, { name: 'entra for acme', outcome: 'federate', upstreamIdpId: id, loginDomains: ['acme.test'] }),
    );
    const detail = (await call('GET', `/api/admin/upstreams/${id}`)).json();
    expect(detail.routingRules).toMatchObject([{ name: 'entra for acme', enabled: true }]);
  });

  it('lets a reader read and refuses every write', async () => {
    const { id } = await create();
    expect((await call('GET', `/api/admin/upstreams/${id}/group-mappings`, undefined, reader)).statusCode).toBe(200);
    expect((await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, { mappings: [] }, reader)).statusCode).toBe(403);
    expect((await call('POST', `/api/admin/upstreams/${id}/test`, undefined, reader)).statusCode).toBe(403);
    expect(
      (await call('DELETE', `/api/admin/upstreams/${id}?ackLinks=0&ackMemberships=0`, undefined, reader)).statusCode,
    ).toBe(403);
  });
});

describe('upstream identity providers: group mappings', () => {
  it('replaces the set, lists it, and audits the change', async () => {
    const { id } = await create();
    const group = await withTenant(ctx.tenantId, (tx) => createGroup(tx, 'Finance'));

    const saved = await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, {
      mappings: [{ value: 'finance-team', groupId: group.id }],
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ added: 1, removed: 0, membershipsRemoved: 0 });

    const listed = await call('GET', `/api/admin/upstreams/${id}/group-mappings`);
    expect(listed.json().mappings).toMatchObject([
      { value: 'finance-team', groupId: group.id, groupName: 'Finance' },
    ]);
    expect(await actions(id)).toContain('access.upstream_group_mappings_changed');
  });

  it('refuses a group synced from a directory source, on the row that named it', async () => {
    const { id } = await create();
    const group = await withTenant(ctx.tenantId, async (tx) => {
      const source = await tx.directorySource.create({
        data: { tenantId: ctx.tenantId, name: 'AD', config: {}, secretName: 'ad' },
      });
      const created = await createGroup(tx, 'Synced');
      return tx.group.update({ where: { id: created.id }, data: { sourceId: source.id, sourceAnchor: 'g' } });
    });
    const res = await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, {
      mappings: [{ value: 'synced', groupId: group.id }],
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      detail: 'Group "Synced" is synced from a directory source. Choose a group that is not.',
      errors: [{ path: 'mappings.0.groupId' }],
    });
  });

  it('refuses an unknown group and a malformed body', async () => {
    const { id } = await create();
    expect(
      (
        await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, {
          mappings: [{ value: 'x', groupId: '00000000-0000-4000-8000-000000000000' }],
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, { mappings: [{ value: '', groupId: 'no' }] }))
        .statusCode,
    ).toBe(400);
    expect(
      (await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, { mappings: [], extra: 1 })).statusCode,
    ).toBe(400);
  });

  it('will not remove by hand a member a mapping added, and says where to change it', async () => {
    const { id, name } = await create();
    const { group, user } = await withTenant(ctx.tenantId, async (tx) => ({
      group: await createGroup(tx, 'Finance'),
      user: await createUser(tx, { login: 'jdoe', email: 'jdoe@acme.test', displayName: 'J Doe' }),
    }));
    await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, {
      mappings: [{ value: 'finance-team', groupId: group.id }],
    });
    await syncUpstreamGroups(ctx.tenantId, { id, name }, user.id, ['finance-team'], null);

    const directory = await sessionWith('dir', [PERMISSIONS.DIRECTORY_READ, PERMISSIONS.DIRECTORY_WRITE]);
    const members = await call('GET', `/api/admin/groups/${group.id}/members`, undefined, directory);
    expect(members.json().users).toMatchObject([
      { login: 'jdoe', membershipOrigin: 'upstream', membershipUpstream: 'Entra ID' },
    ]);

    const removal = await call('DELETE', `/api/admin/groups/${group.id}/members/${user.id}`, undefined, directory);
    expect(removal.statusCode).toBe(409);
    expect(removal.json().detail).toBe(
      "J Doe was added by an identity provider's group mapping. Change the mapping to remove them.",
    );

    // Adding them by hand makes the membership an administrator's.
    expect(
      (await call('POST', `/api/admin/groups/${group.id}/members/${user.id}`, undefined, directory)).statusCode,
    ).toBe(204);
    expect(
      (await call('DELETE', `/api/admin/groups/${group.id}/members/${user.id}`, undefined, directory)).statusCode,
    ).toBe(204);
  });
});

describe('upstream identity providers: test', () => {
  it('reads an OIDC provider\'s discovery document and reports what it found', async () => {
    let issuer = '';
    stub = createServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => stub!.listen(0, '127.0.0.1', resolve));
    issuer = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

    const { id } = await create({ ...OIDC, issuerUrl: issuer });
    const res = await call('POST', `/api/admin/upstreams/${id}/test`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ok: true,
      discovered: { issuer, tokenEndpoint: `${issuer}/token`, jwksUri: `${issuer}/jwks`, userinfoEndpoint: null },
    });
    const byCheck = Object.fromEntries(
      (res.json().checks as Array<{ check: string; status: string }>).map((c) => [c.check, c.status]),
    );
    expect(byCheck).toEqual({
      discovery: 'ok',
      endpoints: 'ok',
      signing_keys: 'ok',
      signing_algorithm: 'ok',
      // No secret stored: a public client. Said, not failed.
      client_secret: 'warning',
    });
    expect(await actions(id)).toContain('access.upstream_tested');
  });

  it('reports a provider that cannot be reached as a failed check, not an error', async () => {
    // A closed port on loopback: refused at once, nothing to wait for.
    const { id } = await create({ ...OIDC, issuerUrl: 'http://127.0.0.1:9' });
    const res = await call('POST', `/api/admin/upstreams/${id}/test`);
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(false);
    expect(res.json().checks[0]).toMatchObject({ check: 'discovery', status: 'failed' });
    expect(res.json().discovered).toBeNull();
  });

  it('reads the certificates of a SAML provider without fetching anything', async () => {
    const key = await ensureActiveKey(ctx.tenantId, localMasterKeyProvider(Buffer.alloc(32, 7)), 'saml');
    const { id } = await create({
      slug: 'adfs',
      name: 'ADFS',
      protocol: 'saml',
      ssoUrl: 'https://adfs.example.test/sso',
      idpCertificates: [key.certificate],
    });
    const res = await call('POST', `/api/admin/upstreams/${id}/test`);
    expect(res.json()).toMatchObject({
      ok: true,
      discovered: null,
      checks: [
        { check: 'sso_url', status: 'ok' },
        { check: 'certificates', status: 'ok' },
      ],
    });
    expect(res.json().certificates).toHaveLength(1);
    expect(res.json().certificates[0]).toMatchObject({ expired: false });
    expect(res.json().certificates[0].notAfter).not.toBeNull();

    const detail = (await call('GET', `/api/admin/upstreams/${id}`)).json();
    expect(detail.serviceProvider).toEqual({
      entityId: expect.stringMatching(/\/federation\/saml\/metadata$/),
      acsUrl: expect.stringMatching(/\/federation\/saml\/acs$/),
      metadataUrl: expect.stringMatching(/\/federation\/saml\/metadata\?upstream=adfs$/),
    });
  });
});

describe('upstream identity providers: delete', () => {
  it('refuses while a sign-in rule uses it, then deletes once the counts are confirmed', async () => {
    const { id, name } = await create({ ...OIDC, clientSecret: 'super-secret-value' });
    const { group, user, ruleId } = await withTenant(ctx.tenantId, async (tx) => {
      const g = await createGroup(tx, 'Finance');
      const kept = await createGroup(tx, 'Sales');
      const u = await createUser(tx, { login: 'jdoe', email: 'jdoe@acme.test', displayName: 'J Doe' });
      await addMember(tx, kept.id, u.id);
      await tx.upstreamLink.create({
        data: { tenantId: ctx.tenantId, upstreamIdpId: id, userId: u.id, subject: 'sub-1' },
      });
      const rule = await addRule(tx, { name: 'entra for acme', outcome: 'federate', upstreamIdpId: id });
      return { group: g, user: u, ruleId: rule.id };
    });
    await call('PUT', `/api/admin/upstreams/${id}/group-mappings`, {
      mappings: [{ value: 'finance-team', groupId: group.id }],
    });
    await syncUpstreamGroups(ctx.tenantId, { id, name }, user.id, ['finance-team'], null);

    const inUse = await call('DELETE', `/api/admin/upstreams/${id}?ackLinks=1&ackMemberships=1`);
    expect(inUse.statusCode).toBe(409);
    expect(inUse.json().detail).toBe(
      'Sign-in rule "entra for acme" sends sign-ins to "Entra ID". Delete the rule first.',
    );
    await withTenant(ctx.tenantId, (tx) => tx.authPolicyRule.delete({ where: { id: ruleId } }));

    // No acknowledgement, and a stale one.
    expect((await call('DELETE', `/api/admin/upstreams/${id}`)).statusCode).toBe(400);
    const stale = await call('DELETE', `/api/admin/upstreams/${id}?ackLinks=0&ackMemberships=0`);
    expect(stale.statusCode).toBe(409);
    expect(stale.json().type).toContain('upstream-counts-changed');

    const deleted = await call('DELETE', `/api/admin/upstreams/${id}?ackLinks=1&ackMemberships=1`);
    expect(deleted.statusCode).toBe(204);
    expect((await call('GET', `/api/admin/upstreams/${id}`)).statusCode).toBe(404);

    const left = await withTenant(ctx.tenantId, async (tx) => ({
      memberships: await tx.groupMembership.findMany({ where: { userId: user.id }, select: { origin: true } }),
      links: await tx.upstreamLink.count(),
      account: await tx.user.findUnique({ where: { id: user.id }, select: { status: true } }),
    }));
    // The membership the mapping gave is gone; the one given by hand is not.
    expect(left).toEqual({ memberships: [{ origin: 'direct' }], links: 0, account: { status: 'active' } });
    expect(await actions(id)).toContain('access.upstream_deleted');
  });
});
