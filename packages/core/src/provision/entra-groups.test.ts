import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase, verifyTestEmailDomains } from '@syntra/db/src/test-support.js';
import { entraTargetConnector, forgetEntraTokens, type TargetConnector } from '@syntra/connectors';
import { startFakeGraphServer, type FakeGraphServer } from '@syntra/connectors/testing';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { createTarget, upsertAccountProfile, upsertBusinessRule } from './target-service.js';
import { refreshEntitlements } from './entitlement-service.js';
import { previewProvisionRun } from './run-service.js';
import { applyProvisionRun } from './apply.js';
import { explainPersonAccess } from './explain.js';

/**
 * Entra ID group kinds and nesting through a REAL run, against the fake
 * Graph: catalog refresh, rule, preview, apply. The same seam as
 * `flat-target.test.ts`: the stored config names https URLs and the real
 * connector is pointed at the loopback fake.
 */
const pointedAt = <C>(
  connector: TargetConnector<C>,
  rewrite: (config: Record<string, unknown>) => Record<string, unknown>,
): TargetConnector<never> =>
  new Proxy(connector, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (config: Record<string, unknown>, ...rest: unknown[]) =>
        (value as (...a: unknown[]) => unknown).call(target, rewrite(config), ...rest);
    },
  }) as unknown as TargetConnector<never>;

const provider = localMasterKeyProvider(Buffer.alloc(32, 7));
const NOW = new Date('2026-06-15T00:00:00Z');
const noSleep = async () => undefined;

const TENANT_GUID = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SECRET = 'client-secret-value';

const G_FINANCE = 'bbbbbbbb-0000-0000-0000-000000000001';
const G_DYNAMIC = 'bbbbbbbb-0000-0000-0000-000000000002';
const G_ADMINS = 'bbbbbbbb-0000-0000-0000-000000000003';
const G_TEAM = 'bbbbbbbb-0000-0000-0000-000000000004';
const G_STAFF = 'bbbbbbbb-0000-0000-0000-000000000005';

const flatProfile = {
  correlationKeyTemplate: '%person.givenName.first%.%person.familyName%',
  maxUniquenessAttempts: 20,
  containerTemplate: '/',
  fallbackContainer: '/',
  attributeTemplates: {
    displayName: '%person.givenName% %person.familyName%',
    givenName: '%person.givenName%',
    familyName: '%person.familyName%',
  },
  initialPasswordPolicy: { length: 24 },
  initialPasswordDelivery: 'vaultOnly' as const,
};

let tenantId: string;
let graph: FakeGraphServer;

beforeEach(async () => {
  await resetDatabase();
  const t = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
  await verifyTestEmailDomains(t.id);
  tenantId = t.id;
  forgetEntraTokens();
  graph = await startFakeGraphServer({
    tenantId: TENANT_GUID,
    clientId: CLIENT,
    clientSecret: SECRET,
    users: [],
    groups: [
      { id: G_FINANCE, displayName: 'Finance', securityEnabled: true, mailEnabled: false, groupTypes: [], members: [] },
      { id: G_DYNAMIC, displayName: 'All Finance', securityEnabled: true, mailEnabled: false, groupTypes: ['DynamicMembership'], membershipRule: 'user.department -eq "Finance"', members: [] },
      { id: G_ADMINS, displayName: 'Finance Admins', securityEnabled: true, mailEnabled: false, groupTypes: [], members: [], isAssignableToRole: true },
      { id: G_TEAM, displayName: 'Care Team', securityEnabled: true, mailEnabled: false, groupTypes: [], members: [] },
      { id: G_STAFF, displayName: 'Staff', securityEnabled: true, mailEnabled: false, groupTypes: [], members: [], memberGroups: [G_TEAM] },
    ],
    // The token lists its permissions, and RoleManagement.ReadWrite.Directory
    // is not among them.
    appRoles: ['User.ReadWrite.All', 'GroupMember.ReadWrite.All', 'Group.Read.All'],
  });
});

afterEach(async () => {
  await graph.close();
});

const entra = () =>
  pointedAt(entraTargetConnector, (config) => ({
    ...config,
    graphBaseUrl: graph.baseUrl,
    tokenUrl: graph.tokenUrl,
  }));

async function setUp() {
  const { id: targetId } = await createTarget(tenantId, provider, null, {
    type: 'entraId',
    name: 'Contoso Entra',
    config: {
      tenantId: TENANT_GUID,
      clientId: CLIENT,
      graphBaseUrl: 'https://graph.fake.test/v1.0',
      tokenUrl: `https://login.fake.test/${TENANT_GUID}/oauth2/v2.0/token`,
      allowPrivateAddresses: true,
      userPrincipalDomain: 'contoso.com',
    },
    bindPassword: SECRET,
  });
  await upsertAccountProfile(tenantId, null, targetId, flatProfile);
  await refreshEntitlements(tenantId, provider, null, targetId, entra());
  const rows = await withTenant(tenantId, (tx) =>
    tx.entitlement.findMany({ where: { targetSystemId: targetId } }),
  );
  const idOf = (externalId: string) => rows.find((r) => r.externalId === externalId)!.id;
  const personId = await withTenant(tenantId, async (tx) => {
    const person = await tx.person.create({ data: { tenantId, givenName: 'Anna', familyName: 'Novak' } });
    await tx.contract.create({
      data: {
        tenantId,
        personId: person.id,
        sequence: 1,
        isPrimary: true,
        startDate: new Date('2020-01-01T00:00:00Z'),
        department: 'Finance',
      },
    });
    return person.id;
  });
  return { targetId, idOf, rows, personId };
}

const rule = (targetId: string, entitlementIds: string[], id?: string) =>
  upsertBusinessRule(tenantId, null, targetId, {
    ...(id === undefined ? {} : { id }),
    name: 'Finance staff',
    condition: { field: 'contract.department', op: 'equals', value: 'Finance' },
    grantsAccount: true,
    enabled: true,
    entitlementIds,
  });

const actionsOf = (runId: string) =>
  withTenant(tenantId, (tx) =>
    tx.provisionAction.findMany({ where: { runId }, orderBy: { sequence: 'asc' } }),
  );

let reviewers = 0;
async function previewAndApply(targetId: string) {
  const connector = entra();
  const run = await previewProvisionRun(tenantId, provider, targetId, { now: NOW, connector });
  const planned = await actionsOf(run.id);
  reviewers += 1;
  const reviewer = await withTenant(tenantId, (tx) =>
    tx.user.create({
      data: { tenantId, login: `reviewer${reviewers}`, email: `reviewer${reviewers}@acme.test`, displayName: 'Reviewer' },
    }),
  );
  const result = await applyProvisionRun(tenantId, provider, run.id, {
    confirm: true,
    confirmedByUserId: reviewer.id,
    connector,
    now: NOW,
    sleep: noSleep,
  });
  return { run, planned, actions: await actionsOf(run.id), result };
}

describe('Entra ID group kinds in a run', () => {
  it('stores each group kind on the catalog', async () => {
    const { rows } = await setUp();
    const by = (externalId: string) => rows.find((r) => r.externalId === externalId)!;
    expect(by(G_FINANCE)).toMatchObject({ groupKind: 'security', manageable: true, roleAssignable: false, writeRefusal: null });
    expect(by(G_DYNAMIC)).toMatchObject({ manageable: false, membershipKind: 'dynamic' });
    expect(by(G_ADMINS)).toMatchObject({ roleAssignable: true, manageable: true });
    expect(by(G_ADMINS).writeRefusal).toMatch(/RoleManagement\.ReadWrite\.Directory/);
    expect(by(G_STAFF).hasGroupMembers).toBe(true);
    expect(by(G_TEAM).hasGroupMembers).toBe(false);
  });

  it('skips a dynamic group as "cannot be granted here" and refuses a role-assignable one', async () => {
    const { targetId, idOf } = await setUp();
    await rule(targetId, [idOf(G_FINANCE), idOf(G_DYNAMIC), idOf(G_ADMINS)]);

    const { actions, result } = await previewAndApply(targetId);

    const grantOf = (externalId: string) =>
      actions.find((a) => a.actionType === 'grant_entitlement' && a.entitlementId === idOf(externalId))!;
    expect(grantOf(G_FINANCE).status).toBe('applied');
    expect(grantOf(G_DYNAMIC).status).toBe('skipped');
    expect(grantOf(G_DYNAMIC).message).toBe(
      'Cannot be granted here: dynamic membership group, whose members Entra sets from a rule.',
    );
    expect(grantOf(G_ADMINS).status).toBe('refused');
    expect(grantOf(G_ADMINS).message).toMatch(
      /^Finance Admins is a role-assignable group\. The app registration lacks RoleManagement\.ReadWrite\.Directory\./,
    );
    // The refusal is fixable configuration and keeps the run from a clean finish.
    expect(result.status).toBe('partially_applied');
    expect(result.failed).toBe(0);

    expect(graph.groups.get(G_FINANCE)?.members).toHaveLength(1);
    expect(graph.groups.get(G_DYNAMIC)?.members).toEqual([]);
    expect(graph.groups.get(G_ADMINS)?.members).toEqual([]);
    expect(graph.requests.some((r) => r.method === 'POST' && r.url.includes(`/groups/${G_DYNAMIC}/`))).toBe(false);
    expect(graph.requests.some((r) => r.method === 'POST' && r.url.includes(`/groups/${G_ADMINS}/`))).toBe(false);
  });

  it('finishes clean when the only thing it cannot do is a dynamic group', async () => {
    const { targetId, idOf } = await setUp();
    await rule(targetId, [idOf(G_FINANCE), idOf(G_DYNAMIC)]);

    const { result } = await previewAndApply(targetId);

    expect(result.status).toBe('applied');
  });

  it('reports a membership the dynamic rule gave as held: no grant, no revoke, no drift', async () => {
    const { targetId, idOf, personId } = await setUp();
    const { id: ruleId } = await rule(targetId, [idOf(G_DYNAMIC)]);
    await previewAndApply(targetId);
    const account = await withTenant(tenantId, (tx) => tx.targetAccount.findFirstOrThrow({ where: { personId } }));
    // Entra's rule adds her.
    graph.groups.get(G_DYNAMIC)!.members.push(account.anchor!);

    const second = await previewProvisionRun(tenantId, provider, targetId, { now: NOW, connector: entra() });
    expect(await actionsOf(second.id)).toEqual([]);

    // Not named by any rule now, under authoritative enforcement: still left alone.
    await rule(targetId, [], ruleId);
    await withTenant(tenantId, (tx) =>
      tx.targetSystem.update({ where: { id: targetId }, data: { enforcementMode: 'authoritative' } }),
    );
    const third = await previewProvisionRun(tenantId, provider, targetId, { now: NOW, connector: entra() });
    expect((await actionsOf(third.id)).filter((a) => a.actionType === 'revoke_entitlement' && a.status !== 'skipped')).toEqual([]);
    const drift = await withTenant(tenantId, (tx) =>
      tx.driftFinding.findMany({ where: { targetSystemId: targetId, entitlementId: idOf(G_DYNAMIC) } }),
    );
    expect(drift).toEqual([]);
  });
});

describe('Entra ID nested groups in a run', () => {
  async function withNestedHolder() {
    const setup = await setUp();
    const { id: ruleId } = await rule(setup.targetId, []);
    await previewAndApply(setup.targetId);
    const account = await withTenant(tenantId, (tx) =>
      tx.targetAccount.findFirstOrThrow({ where: { personId: setup.personId } }),
    );
    // She is put in Care Team, which sits in Staff.
    graph.groups.get(G_TEAM)!.members.push(account.anchor!);
    await rule(setup.targetId, [setup.idOf(G_STAFF)], ruleId);
    return { ...setup, ruleId, accountId: account.id };
  }

  it('does not grant a group she holds through a nested group, and records where it comes from', async () => {
    const { targetId, idOf, personId, accountId } = await withNestedHolder();

    const run = await previewProvisionRun(tenantId, provider, targetId, { now: NOW, connector: entra() });

    expect((await actionsOf(run.id)).filter((a) => a.actionType === 'grant_entitlement')).toEqual([]);
    const account = await withTenant(tenantId, (tx) => tx.targetAccount.findUniqueOrThrow({ where: { id: accountId } }));
    expect(account.inheritedEntitlements).toEqual([
      { entitlementId: idOf(G_STAFF), via: ['Care Team'], direct: false },
    ]);
    const access = await explainPersonAccess(tenantId, personId, NOW);
    expect(access.accounts[0]!.inherited).toEqual([
      { entitlementId: idOf(G_STAFF), displayName: 'Staff', groupKind: 'security', via: ['Care Team'], direct: false },
    ]);
    expect(graph.groups.get(G_STAFF)?.members).toEqual([]);
  });

  it('grants it directly when the target requires direct membership', async () => {
    const { targetId, idOf } = await withNestedHolder();
    await withTenant(tenantId, async (tx) => {
      const target = await tx.targetSystem.findUniqueOrThrow({ where: { id: targetId } });
      await tx.targetSystem.update({
        where: { id: targetId },
        data: { config: { ...(target.config as Record<string, unknown>), requireDirectMembership: true } },
      });
    });

    const { actions, result } = await previewAndApply(targetId);

    const grants = actions.filter((a) => a.actionType === 'grant_entitlement');
    expect(grants.map((a) => a.entitlementId)).toEqual([idOf(G_STAFF)]);
    expect(result.status).toBe('applied');
    expect(graph.groups.get(G_STAFF)?.members).toHaveLength(1);
  });

  it('revokes only the direct membership and says access remains through the nested group', async () => {
    const { targetId, idOf, ruleId, personId } = await withNestedHolder();
    const account = await withTenant(tenantId, (tx) => tx.targetAccount.findFirstOrThrow({ where: { personId } }));
    // A direct membership too, granted by Syntra.
    await withTenant(tenantId, async (tx) => {
      const target = await tx.targetSystem.findUniqueOrThrow({ where: { id: targetId } });
      await tx.targetSystem.update({
        where: { id: targetId },
        data: { config: { ...(target.config as Record<string, unknown>), requireDirectMembership: true } },
      });
    });
    await previewAndApply(targetId);
    expect(graph.groups.get(G_STAFF)?.members).toEqual([account.anchor]);

    await rule(targetId, [], ruleId);
    const { planned, actions } = await previewAndApply(targetId);

    const proposed = planned.find((a) => a.actionType === 'revoke_entitlement')!;
    expect(proposed.entitlementId).toBe(idOf(G_STAFF));
    expect(proposed.message).toMatch(/Direct membership removed\. Access remains through group "Care Team"\./);
    expect(actions.find((a) => a.id === proposed.id)?.status).toBe('applied');
    expect(graph.groups.get(G_STAFF)?.members).toEqual([]);
    // The nesting itself is never touched.
    expect(graph.groups.get(G_STAFF)?.memberGroups).toEqual([G_TEAM]);
    expect(graph.groups.get(G_TEAM)?.members).toEqual([account.anchor]);
  });
});
