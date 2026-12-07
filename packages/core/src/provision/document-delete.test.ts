import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase, verifyTestEmailDomains } from '@syntra/db/src/test-support.js';
import { entraIdDocument, httpTargetConnector, type TargetConnector } from '@syntra/connectors';
import { startFakeGraphServer, type FakeGraphServer } from '@syntra/connectors/testing';
// Not exported by the package: the token cache is the connector's own.
import { forgetAccessTokens } from '../../../connectors/src/http/client.js';
import { localMasterKeyProvider } from '../vault/master-key.js';
import {
  LadderConfigurationError,
  createTarget,
  updateTarget,
  upsertAccountProfile,
  upsertBusinessRule,
} from './target-service.js';
import { previewProvisionRun } from './run-service.js';
import { applyProvisionRun } from './apply.js';

/**
 * `account.delete` through a REAL run: the shipped Entra ID document, the
 * HTTP connector, the planner, the guard and the apply, against a fake Graph.
 *
 * The one seam: a connector document must name https URLs, and the fake
 * speaks http on the loopback address. `guardedFetch` is replaced by plain
 * `fetch` with the two fake https origins pointed at the fake.
 */
const GRAPH_ORIGIN = 'https://graph.fake.test/v1.0';
const LOGIN_ORIGIN = 'https://login.fake.test';

let graph: FakeGraphServer;

vi.mock('../../../connectors/src/net/guarded-fetch.js', () => ({
  guardedFetch: () => (url: string | URL, init?: RequestInit) => {
    const tokenOrigin = new URL(graph.tokenUrl).origin;
    const target = String(url)
      .replace(GRAPH_ORIGIN, graph.baseUrl)
      .replace(LOGIN_ORIGIN, tokenOrigin);
    return fetch(target, init);
  },
}));

const provider = localMasterKeyProvider(Buffer.alloc(32, 9));
const NOW = new Date('2026-06-15T00:00:00Z');
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
const noSleep = async () => undefined;
const TENANT_GUID = '11111111-2222-3333-4444-555555555555';
const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const SECRET = 'client-secret-value';
const ANCHOR = 'u-anna';
const connector = httpTargetConnector as unknown as TargetConnector<never>;

let tenantId: string;

beforeEach(async () => {
  await resetDatabase();
  const t = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
  await verifyTestEmailDomains(t.id);
  tenantId = t.id;
  // Each test has its own fake Graph, which knows none of the last one's tokens.
  forgetAccessTokens();
  graph = await startFakeGraphServer({
    tenantId: TENANT_GUID,
    clientId: CLIENT,
    clientSecret: SECRET,
    users: [{ id: ANCHOR, userPrincipalName: 'anna.novak@contoso.com', displayName: 'Anna Novak', accountEnabled: false }],
    groups: [],
  });
});

afterEach(async () => {
  await graph.close();
});

const document = (withDelete: boolean) => {
  const doc = structuredClone(entraIdDocument);
  if (doc.auth.type !== 'oauth2') throw new Error('Entra document must use OAuth');
  doc.auth.tokenUrl = `${LOGIN_ORIGIN}/${TENANT_GUID}/oauth2/v2.0/token`;
  doc.auth.clientId = CLIENT;
  doc.baseUrl = GRAPH_ORIGIN;
  if (!withDelete) delete doc.account.delete;
  return doc;
};

/** The target, and Anna: left on 1 January, her account disabled at the target. */
async function leaverOn(withDelete: boolean) {
  const { id: targetId } = await createTarget(tenantId, provider, null, {
    type: 'httpJson',
    name: 'Contoso Entra (document)',
    config: { document: document(withDelete) },
    bindPassword: SECRET,
  });
  await upsertAccountProfile(tenantId, null, targetId, {
    correlationKeyTemplate: '%person.givenName.first%.%person.familyName%',
    maxUniquenessAttempts: 20,
    containerTemplate: '/',
    fallbackContainer: '/',
    attributeTemplates: { displayName: '%person.givenName% %person.familyName%' },
    initialPasswordPolicy: { length: 24 },
    initialPasswordDelivery: 'vaultOnly',
  });
  await upsertBusinessRule(tenantId, null, targetId, {
    name: 'Finance staff',
    condition: { field: 'contract.department', op: 'equals', value: 'Finance' },
    grantsAccount: true,
    enabled: true,
    entitlementIds: [],
  });
  const accountId = await withTenant(tenantId, async (tx) => {
    const person = await tx.person.create({ data: { tenantId, givenName: 'Anna', familyName: 'Novak' } });
    await tx.contract.create({
      data: {
        tenantId,
        personId: person.id,
        sequence: 1,
        isPrimary: true,
        startDate: day('2020-01-01'),
        endDate: day('2026-01-01'),
        department: 'Finance',
      },
    });
    const account = await tx.targetAccount.create({
      data: {
        tenantId,
        targetSystemId: targetId,
        personId: person.id,
        anchor: ANCHOR,
        correlationKey: 'anna.novak',
        status: 'disabled',
        disabledAt: day('2026-01-02'),
      },
    });
    // Somebody still employed, outside the rule: a tenant with no active
    // contract at all is held as a broken HR feed.
    const colleague = await tx.person.create({ data: { tenantId, givenName: 'Bea', familyName: 'Olsen' } });
    await tx.contract.create({
      data: { tenantId, personId: colleague.id, sequence: 1, isPrimary: true, startDate: day('2020-01-01'), department: 'Sales' },
    });
    await tx.targetSystem.update({ where: { id: targetId }, data: { lastAppliedRunAt: day('2026-06-01') } });
    return account.id;
  });
  return { targetId, accountId };
}

const actionsOf = (runId: string) =>
  withTenant(tenantId, (tx) => tx.provisionAction.findMany({ where: { runId }, orderBy: { sequence: 'asc' } }));

async function previewAndApply(targetId: string) {
  const run = await previewProvisionRun(tenantId, provider, targetId, { now: NOW, connector });
  const confirmedBy = await withTenant(tenantId, (tx) =>
    tx.user.create({ data: { tenantId, login: 'reviewer', email: 'reviewer@acme.test', displayName: 'Reviewer' } }),
  );
  const result = await applyProvisionRun(tenantId, provider, run.id, {
    confirm: true,
    confirmedByUserId: confirmedBy.id,
    connector,
    now: NOW,
    sleep: noSleep,
  });
  return { run, actions: await actionsOf(run.id), result };
}

const accountStatus = (accountId: string) =>
  withTenant(tenantId, async (tx) => (await tx.targetAccount.findUniqueOrThrow({ where: { id: accountId } })).status);

const deleteRequests = () => graph.requests.filter((r) => r.method === 'DELETE' && r.url.startsWith('/v1.0/users/'));

describe('a REST API target whose document declares account.delete (shipped Entra ID document)', () => {
  it('starts at never, then deletes a disabled leaver behind the delete threshold', async () => {
    const { targetId, accountId } = await leaverOn(true);
    const before = await previewProvisionRun(tenantId, provider, targetId, { now: NOW, connector });
    expect((await actionsOf(before.id)).map((a) => a.actionType)).not.toContain('delete_account');

    await updateTarget(tenantId, provider, null, targetId, { ladder: { deleteAfterDays: 30 } });
    const { run, actions, result } = await previewAndApply(targetId);

    // 1 of 1 accounts is above the 2% default: held for confirmation.
    expect(run.requiresConfirmation).toBe(true);
    expect(run.blockedReason).toContain('would delete 1 of 1 accounts');
    const deletes = actions.filter((a) => a.actionType === 'delete_account');
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.accountId).toBe(accountId);
    expect(result.failed).toBe(0);
    expect(deleteRequests().map((r) => r.url)).toEqual([`/v1.0/users/${ANCHOR}`]);
    expect(graph.users.has(ANCHOR)).toBe(false);
    expect(await accountStatus(accountId)).toBe('deleted');
  });

  it('never records a delete the target answered 503 as deleted', async () => {
    const { targetId, accountId } = await leaverOn(true);
    await updateTarget(tenantId, provider, null, targetId, { ladder: { deleteAfterDays: 30 } });
    graph.failNext(10, 503, /^DELETE \/users\//);

    const { actions, result } = await previewAndApply(targetId);

    expect(actions.filter((a) => a.actionType === 'delete_account')).toHaveLength(1);
    expect(result.applied).toBe(0);
    expect(deleteRequests().length).toBeGreaterThan(0);
    expect(graph.users.has(ANCHOR)).toBe(true);
    expect(await accountStatus(accountId)).toBe('disabled');
  });

  it('refuses the days, and every delete, for a document without account.delete', async () => {
    const { targetId, accountId } = await leaverOn(false);
    await expect(
      updateTarget(tenantId, provider, null, targetId, { ladder: { deleteAfterDays: 30 } }),
    ).rejects.toBeInstanceOf(LadderConfigurationError);

    // Set behind the service's back: the run still sends nothing.
    await withTenant(tenantId, (tx) => tx.targetSystem.update({ where: { id: targetId }, data: { deleteAfterDays: 30 } }));
    const { actions } = await previewAndApply(targetId);

    for (const action of actions.filter((a) => a.actionType === 'delete_account')) {
      expect(action.status).toBe('refused');
    }
    expect(deleteRequests()).toEqual([]);
    expect(graph.users.has(ANCHOR)).toBe(true);
    expect(await accountStatus(accountId)).toBe('disabled');
  });

  it('refuses taking account.delete out of the document while the days are set', async () => {
    const { targetId } = await leaverOn(true);
    await updateTarget(tenantId, provider, null, targetId, { ladder: { deleteAfterDays: 30 } });
    await expect(
      updateTarget(tenantId, provider, null, targetId, { config: { document: document(false) } }),
    ).rejects.toMatchObject({ code: 'ladder-delete-undeclared' });
  });
});
