import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { createUser } from '../directory/user-service.js';
import { addMember, createGroup } from '../directory/group-service.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import {
  UpstreamDeleteError,
  deleteUpstream,
  getUpstreamDetail,
  upsertUpstream,
  type UpstreamIdpRecord,
  type UpstreamInput,
} from './upstream-service.js';
import {
  UpstreamGroupMappingError,
  listUpstreamGroupMappings,
  replaceUpstreamGroupMappings,
  syncUpstreamGroups,
} from './group-mapping.js';

const keyProvider = localMasterKeyProvider(Buffer.alloc(32, 7));
const ACTOR = { userId: null, sourceIp: null };

let tenantId: string;
let upstream: UpstreamIdpRecord;
let userId: string;
let finance: string;
let sales: string;

const fixture = (over: Partial<UpstreamInput> = {}): UpstreamInput => ({
  slug: 'entra',
  name: 'Entra ID',
  protocol: 'oidc',
  enabled: true,
  issuerUrl: 'https://login.example/entra',
  clientId: 'syntra',
  scopes: ['openid'],
  idpEntityId: null,
  ssoUrl: null,
  idpSloUrl: null,
  ssoBinding: 'HTTP-Redirect',
  idpCertificates: [],
  wantAssertionsSigned: true,
  loginAttribute: 'preferred_username',
  emailAttribute: 'email',
  displayNameAttribute: 'name',
  groupsAttribute: 'groups',
  createUsers: false,
  allowLoginAdoption: false,
  refreshOnLogin: true,
  defaultOrgUnitId: null,
  ...over,
});

// Through `withTenant`, never the bare client: every table here is FORCE ROW
// LEVEL SECURITY, and a bare read that expects no rows passes without looking.
const memberships = (id: string = tenantId) =>
  withTenant(id, (tx) =>
    tx.groupMembership.findMany({
      select: { groupId: true, userId: true, origin: true, upstreamIdpId: true },
      orderBy: { groupId: 'asc' },
    }),
  );
const events = (action: string) =>
  withTenant(tenantId, (tx) =>
    tx.auditEvent.findMany({ where: { action }, orderBy: { sequence: 'asc' } }),
  );
const map = (pairs: Array<[string, string]>, to: UpstreamIdpRecord = upstream) =>
  withTenant(tenantId, (tx) =>
    replaceUpstreamGroupMappings(
      tx,
      to,
      pairs.map(([value, groupId]) => ({ value, groupId })),
      ACTOR,
    ),
  );
const signIn = (asserted: string[], as: UpstreamIdpRecord = upstream, who: string = userId) =>
  syncUpstreamGroups(tenantId, as, who, asserted, '203.0.113.9');

beforeEach(async () => {
  await resetDatabase();
  const tenant = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
  tenantId = tenant.id;
  await withTenant(tenantId, async (tx) => {
    upstream = await upsertUpstream(tx, keyProvider, fixture());
    userId = (await createUser(tx, { login: 'jdoe', email: 'jdoe@acme.test', displayName: 'J Doe' })).id;
    finance = (await createGroup(tx, 'Finance')).id;
    sales = (await createGroup(tx, 'Sales')).id;
  });
});

describe('replaceUpstreamGroupMappings', () => {
  it('stores the set, and lists it with the group names', async () => {
    const result = await map([
      ['finance-team', finance],
      ['  sales-team  ', sales],
      ['finance-team', finance],
    ]);
    expect(result).toMatchObject({ added: 2, removed: 0, membershipsRemoved: 0 });
    expect(result.mappings.map((m) => [m.value, m.groupName])).toEqual([
      ['finance-team', 'Finance'],
      ['sales-team', 'Sales'],
    ]);
    expect(await events('access.upstream_group_mappings_changed')).toHaveLength(1);
  });

  it('records nothing when the set did not change', async () => {
    await map([['finance-team', finance]]);
    expect(await map([['finance-team', finance]])).toMatchObject({ added: 0, removed: 0 });
    expect(await events('access.upstream_group_mappings_changed')).toHaveLength(1);
  });

  it('refuses a group synced from a directory source, and saves nothing', async () => {
    await withTenant(tenantId, async (tx) => {
      const source = await tx.directorySource.create({
        data: { tenantId, name: 'AD', type: 'ldap', config: {}, secretName: 'ad' },
      });
      await tx.group.update({ where: { id: sales }, data: { sourceId: source.id, sourceAnchor: 's' } });
    });
    await expect(
      map([
        ['finance-team', finance],
        ['sales-team', sales],
      ]),
    ).rejects.toMatchObject({ code: 'source-owned-group', index: 1 });
    expect(await withTenant(tenantId, (tx) => listUpstreamGroupMappings(tx, upstream.id))).toEqual([]);
  });

  it("refuses another tenant's group as unknown", async () => {
    const other = await prisma.tenant.create({ data: { name: 'Beta', slug: 'beta' } });
    const theirs = await withTenant(other.id, (tx) => createGroup(tx, 'Admins'));
    await expect(map([['admins', theirs.id]])).rejects.toBeInstanceOf(UpstreamGroupMappingError);
    await expect(map([['admins', theirs.id]])).rejects.toMatchObject({ code: 'unknown-group' });
  });

  it('removes the memberships it gave when a group is no longer mapped, and no others', async () => {
    const direct = await withTenant(tenantId, async (tx) => {
      const user = await createUser(tx, { login: 'ann', email: 'ann@acme.test', displayName: 'Ann' });
      await addMember(tx, finance, user.id);
      return user.id;
    });
    await map([
      ['finance-team', finance],
      ['sales-team', sales],
    ]);
    await signIn(['finance-team', 'sales-team']);
    expect(await memberships()).toHaveLength(3);

    const result = await map([['sales-team', sales]]);
    expect(result).toMatchObject({ removed: 1, membershipsRemoved: 1 });
    expect(await memberships()).toEqual(
      expect.arrayContaining([
        { groupId: finance, userId: direct, origin: 'direct', upstreamIdpId: null },
        { groupId: sales, userId, origin: 'upstream', upstreamIdpId: upstream.id },
      ]),
    );
    expect(await memberships()).toHaveLength(2);

    const removed = await events('federation.group_members_removed');
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ targetType: 'Group', targetId: finance });
    expect(removed[0]!.payload).toMatchObject({
      reason: 'mapping_removed',
      count: 1,
      userIds: [userId],
      upstreamIdpId: upstream.id,
    });
  });

  it('keeps the memberships of a group that is still mapped under another value', async () => {
    await map([
      ['finance-team', finance],
      ['finance-leads', finance],
    ]);
    await signIn(['finance-team']);
    expect(await map([['finance-leads', finance]])).toMatchObject({ removed: 1, membershipsRemoved: 0 });
    // Still a member until a sign-in says which value they are asserted.
    expect(await memberships()).toHaveLength(1);
    await signIn(['finance-team']);
    expect(await memberships()).toHaveLength(0);
  });
});

describe('syncUpstreamGroups', () => {
  beforeEach(async () => {
    await map([
      ['finance-team', finance],
      ['sales-team', sales],
    ]);
  });

  it('adds the mapped groups the upstream asserts, marked as its own', async () => {
    expect(await signIn(['finance-team', 'something-else'])).toEqual({ added: [finance], removed: [] });
    expect(await memberships()).toEqual([
      { groupId: finance, userId, origin: 'upstream', upstreamIdpId: upstream.id },
    ]);

    const added = await events('federation.group_member_added');
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ targetType: 'Group', targetId: finance, sourceIp: '203.0.113.9' });
    expect(added[0]!.payload).toMatchObject({
      group: 'Finance',
      login: 'jdoe',
      userId,
      upstream: 'Entra ID',
      assertedValues: ['finance-team'],
    });
  });

  it('grants nothing for a group nobody mapped, whatever it is called', async () => {
    // The name of a real Syntra group, asserted by the upstream, with no
    // mapping row for it. A name is not a mapping.
    expect(await signIn(['Finance', 'Sales', 'Domain Admins'])).toEqual({ added: [], removed: [] });
    expect(await memberships()).toEqual([]);
  });

  it('compares the asserted value whole and case-sensitively', async () => {
    await signIn(['Finance-Team', 'finance-team ', 'finance']);
    expect(await memberships()).toEqual([]);
  });

  it('removes a membership it gave when the upstream stops asserting it', async () => {
    await signIn(['finance-team', 'sales-team']);
    expect(await signIn(['sales-team'])).toEqual({ added: [], removed: [finance] });
    expect((await memberships()).map((m) => m.groupId)).toEqual([sales]);

    const removed = await events('federation.group_member_removed');
    expect(removed).toHaveLength(1);
    expect(removed[0]!.payload).toMatchObject({ group: 'Finance', userId, upstreamIdpId: upstream.id });
  });

  it('removes every membership it gave when the upstream asserts no groups at all', async () => {
    await signIn(['finance-team', 'sales-team']);
    expect((await signIn([])).removed.sort()).toEqual([finance, sales].sort());
    expect(await memberships()).toEqual([]);
  });

  it('changes nothing, and records nothing, when the assertion matches', async () => {
    await signIn(['finance-team']);
    expect(await signIn(['finance-team'])).toEqual({ added: [], removed: [] });
    expect(await events('federation.group_member_added')).toHaveLength(1);
    expect(await events('federation.group_member_removed')).toHaveLength(0);
  });

  it('never removes, or takes over, a membership an administrator gave', async () => {
    await withTenant(tenantId, (tx) => addMember(tx, finance, userId));

    // Asserted: the row is there already and stays the administrator's.
    expect(await signIn(['finance-team'])).toEqual({ added: [], removed: [] });
    expect(await memberships()).toEqual([
      { groupId: finance, userId, origin: 'direct', upstreamIdpId: null },
    ]);

    // Withdrawn: still the administrator's, so still there.
    expect(await signIn([])).toEqual({ added: [], removed: [] });
    expect(await memberships()).toHaveLength(1);
    expect(await events('federation.group_member_removed')).toHaveLength(0);
  });

  it('never removes a membership a group rule gave', async () => {
    await withTenant(tenantId, (tx) =>
      tx.groupMembership.create({ data: { tenantId, groupId: finance, userId, origin: 'rule' } }),
    );
    await signIn([]);
    expect(await memberships()).toEqual([
      { groupId: finance, userId, origin: 'rule', upstreamIdpId: null },
    ]);
  });

  it('never removes a membership another provider gave', async () => {
    const okta = await withTenant(tenantId, (tx) =>
      upsertUpstream(tx, keyProvider, fixture({ slug: 'okta', name: 'Okta' })),
    );
    await map([['fin', finance]], okta);
    await signIn(['fin'], okta);

    // Entra maps the same group and asserts nothing.
    expect(await signIn([])).toEqual({ added: [], removed: [] });
    expect(await memberships()).toEqual([
      { groupId: finance, userId, origin: 'upstream', upstreamIdpId: okta.id },
    ]);
  });

  it('keeps a member an administrator added again by hand', async () => {
    await signIn(['finance-team']);
    await withTenant(tenantId, (tx) => addMember(tx, finance, userId));
    expect(await memberships()).toEqual([
      { groupId: finance, userId, origin: 'direct', upstreamIdpId: null },
    ]);
    await signIn([]);
    expect(await memberships()).toHaveLength(1);
  });

  it('touches only the person who signed in', async () => {
    const other = await withTenant(tenantId, (tx) =>
      createUser(tx, { login: 'ann', email: 'ann@acme.test', displayName: 'Ann' }),
    );
    await signIn(['finance-team']);
    await signIn(['finance-team'], upstream, other.id);
    await signIn([]);
    expect(await memberships()).toEqual([
      { groupId: finance, userId: other.id, origin: 'upstream', upstreamIdpId: upstream.id },
    ]);
  });

  it('does not add to a group that became source-owned after it was mapped', async () => {
    await withTenant(tenantId, async (tx) => {
      const source = await tx.directorySource.create({
        data: { tenantId, name: 'AD', type: 'ldap', config: {}, secretName: 'ad' },
      });
      await tx.group.update({ where: { id: finance }, data: { sourceId: source.id, sourceAnchor: 'f' } });
    });
    expect(await signIn(['finance-team'])).toEqual({ added: [], removed: [] });
  });

  it('adds nobody to a deactivated group, and keeps a membership the upstream still asserts', async () => {
    await signIn(['finance-team']);
    await withTenant(tenantId, (tx) =>
      tx.group.updateMany({ where: { id: { in: [finance, sales] } }, data: { status: 'inactive' } }),
    );
    expect(await signIn(['finance-team', 'sales-team'])).toEqual({ added: [], removed: [] });
    expect((await memberships()).map((m) => m.groupId)).toEqual([finance]);
    // Withdrawn: removed, deactivated group or not.
    expect(await signIn([])).toEqual({ added: [], removed: [finance] });
  });

  it('adds nothing for a deactivated account, and still removes what was withdrawn', async () => {
    await signIn(['finance-team']);
    await withTenant(tenantId, (tx) =>
      tx.user.update({ where: { id: userId }, data: { status: 'inactive' } }),
    );
    expect(await signIn(['sales-team'])).toEqual({ added: [], removed: [finance] });
    expect(await memberships()).toEqual([]);
  });

  it('the database refuses an upstream row that names no provider, and the reverse', async () => {
    await expect(
      withTenant(tenantId, (tx) =>
        tx.groupMembership.create({ data: { tenantId, groupId: finance, userId, origin: 'upstream' } }),
      ),
    ).rejects.toThrow();
    await expect(
      withTenant(tenantId, (tx) =>
        tx.groupMembership.create({
          data: { tenantId, groupId: finance, userId, origin: 'direct', upstreamIdpId: upstream.id },
        }),
      ),
    ).rejects.toThrow();
  });
});

describe('deleteUpstream', () => {
  it('refuses while a routing rule sends sign-ins to it', async () => {
    await withTenant(tenantId, async (tx) => {
      const policy = await tx.authPolicy.findFirst();
      const policyId =
        policy?.id ?? (await tx.authPolicy.create({ data: { tenantId, defaultOutcome: 'allow' } })).id;
      await tx.authPolicyRule.create({
        data: {
          tenantId,
          policyId,
          position: 1,
          name: 'entra for acme',
          outcome: 'federate',
          upstreamIdpId: upstream.id,
        },
      });
    });
    await expect(
      withTenant(tenantId, (tx) => deleteUpstream(tx, upstream.id, { links: 0, memberships: 0 }, ACTOR)),
    ).rejects.toMatchObject({ code: 'routing-rules' });
    expect(await withTenant(tenantId, (tx) => getUpstreamDetail(tx, upstream.id))).not.toBeNull();
  });

  it('refuses when the counts that were shown have moved', async () => {
    await map([['finance-team', finance]]);
    await signIn(['finance-team']);
    await expect(
      withTenant(tenantId, (tx) => deleteUpstream(tx, upstream.id, { links: 0, memberships: 0 }, ACTOR)),
    ).rejects.toBeInstanceOf(UpstreamDeleteError);
    expect(await memberships()).toHaveLength(1);
  });

  it('removes the provider, its links, mappings, memberships and secret, and keeps the account', async () => {
    const withSecret = await withTenant(tenantId, (tx) =>
      upsertUpstream(tx, keyProvider, fixture({ clientSecret: 's3cret' })),
    );
    await map([['finance-team', finance]]);
    await signIn(['finance-team']);
    await withTenant(tenantId, async (tx) => {
      await tx.upstreamLink.create({
        data: { tenantId, upstreamIdpId: upstream.id, userId, subject: 'sub-1' },
      });
      // A direct membership of the same person, which must survive.
      await addMember(tx, sales, userId);
    });

    const detail = await withTenant(tenantId, (tx) => getUpstreamDetail(tx, withSecret.id));
    expect(detail).toMatchObject({ hasClientSecret: true, linkCount: 1, membershipCount: 1 });
    expect(JSON.stringify(detail)).not.toContain('client_secret');

    await withTenant(tenantId, (tx) =>
      deleteUpstream(tx, upstream.id, { links: 1, memberships: 1 }, ACTOR),
    );

    const after = await withTenant(tenantId, async (tx) => ({
      upstreams: await tx.upstreamIdp.count(),
      links: await tx.upstreamLink.count(),
      mappings: await tx.upstreamGroupMapping.count(),
      secrets: await tx.secret.count({ where: { name: 'upstream:entra:client_secret' } }),
      users: await tx.user.count(),
    }));
    expect(after).toEqual({ upstreams: 0, links: 0, mappings: 0, secrets: 0, users: 1 });
    expect(await memberships()).toEqual([
      { groupId: sales, userId, origin: 'direct', upstreamIdpId: null },
    ]);
    expect(await events('access.upstream_deleted')).toHaveLength(1);
    const removed = await events('federation.group_members_removed');
    expect(removed).toHaveLength(1);
    expect(removed[0]!.payload).toMatchObject({ reason: 'upstream_deleted', userIds: [userId] });
  });
});
