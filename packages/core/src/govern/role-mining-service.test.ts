import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant, type TenantClient } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import {
  RoleMiningRefusedError,
  dismissSuggestion,
  executeRoleMiningRun,
  openSuggestion,
  restoreDismissal,
  roleMiningOverview,
  runRoleMiningAfterSnapshot,
  startRoleMiningRun,
  suggestionPeople,
  updateRoleMiningSettings,
} from './role-mining-service.js';

/**
 * Role mining over a seeded tenant whose right answer is known.
 *
 * Department "Finance" (12 people, in org unit Finance under Root):
 *   - fin-read   held by 11 directly          -> suggested
 *   - fin-write  held by 10 through requests  -> suggested, same rule
 *   - all-staff  held by all 12 through a business rule -> explained, nothing
 *   - group finance-team, 11 direct members   -> group rule suggested
 *   - application Expenses, 11 direct         -> org-unit assignment suggested
 *   - ERP fin-admin, 11 held, privileged      -> suggested and blocked
 * Department "Payments" (10 people, org unit Payments under Root):
 *   - pay-raise 9 held unexplained; the one without it holds pay-approve, and
 *     an SoD rule forbids pay-raise with pay-approve -> suggested and blocked
 * Department "Legal" (3 people): all hold legal-docs -> too small, nothing
 * Engineering and Sales, 20 each, half of each in Oslo; the 10 Oslo
 * engineers hold oslo-vpn -> only the PAIR (Engineering, Oslo) passes
 */

const NOW = new Date('2026-06-15T09:00:00Z');

interface Seeded {
  tenantId: string;
  snapshotId: string;
  targetId: string;
  erpId: string;
  ent: Record<string, string>;
  groupId: string;
  appId: string;
  financeUnitId: string;
  financeIds: string[];
  paymentsIds: string[];
}

let A: Seeded;
let B: Seeded;

type Via = 'direct' | 'request' | 'rule' | 'unexplained' | 'groupDirect';

async function hold(
  tx: TenantClient,
  s: { tenantId: string; snapshotId: string },
  personId: string,
  resource: { systemKind: string; systemId: string; kind: string; id: string; name: string },
  via: Via,
  privileged = false,
) {
  const holding = await tx.holding.create({
    data: {
      tenantId: s.tenantId,
      snapshotId: s.snapshotId,
      subjectKey: `person:${personId}`,
      personId,
      systemKind: resource.systemKind,
      systemId: resource.systemId,
      resourceKind: resource.kind,
      resourceId: resource.id,
      resourceName: resource.name,
      state: 'held',
      privileged,
      observedAt: NOW,
      observedVia: 'test',
      firstSeenAt: NOW,
    },
  });
  const attribution =
    via === 'direct'
      ? { kind: 'direct_assignment', refType: 'AppAssignment', detail: {} }
      : via === 'request'
        ? { kind: 'request', refType: 'AccessGrant', detail: {} }
        : via === 'rule'
          ? { kind: 'business_rule', refType: 'BusinessRule', detail: { ruleEnabled: true } }
          : via === 'groupDirect'
            ? { kind: 'manual', refType: 'AuditEvent', detail: {} }
            : { kind: 'discovered', refType: 'ProvisionRun', detail: {} };
  await tx.holdingAttribution.create({
    data: { tenantId: s.tenantId, holdingId: holding.id, refId: null, resolvedAt: NOW, ...attribution },
  });
}

async function people(
  tx: TenantClient,
  tenantId: string,
  label: string,
  n: number,
  contract: { department: string; location?: string },
  options: { orgUnitId?: string; withLogin?: boolean } = {},
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const person = await tx.person.create({
      data: {
        tenantId,
        givenName: `${label}${String(i).padStart(2, '0')}`,
        familyName: 'Person',
        orgUnitId: options.orgUnitId ?? null,
      },
    });
    await tx.contract.create({
      data: {
        tenantId,
        personId: person.id,
        sequence: 1,
        isPrimary: true,
        startDate: new Date('2020-01-01'),
        department: contract.department,
        location: contract.location ?? null,
      },
    });
    if (options.withLogin === true) {
      await tx.user.create({
        data: {
          tenantId,
          login: `${label.toLowerCase()}${i}`,
          email: `${label.toLowerCase()}${i}@acme.test`,
          displayName: `${label}${i}`,
          personId: person.id,
        },
      });
    }
    ids.push(person.id);
  }
  return ids;
}

async function seed(slug: string): Promise<Seeded> {
  const tenant = await prisma.tenant.create({ data: { name: slug, slug } });
  const tenantId = tenant.id;
  return withTenant(tenantId, async (tx) => {
    const snapshot = await tx.accessSnapshot.create({
      data: { tenantId, kind: 'manual', asOf: NOW, status: 'complete' },
    });
    await tx.snapshotSource.create({
      data: {
        tenantId,
        snapshotId: snapshot.id,
        sourceKind: 'syntraInternal',
        sourceId: 'syntra',
        sourceName: 'Syntra',
        completeness: 'complete',
        staleness: 'fresh',
        freshnessSlaHours: 24,
      },
    });
    const s = { tenantId, snapshotId: snapshot.id };

    const target = await tx.targetSystem.create({
      data: { tenantId, name: 'AD', config: { url: 'ldaps://ad.example.test', tlsMode: 'ldaps' }, secretName: `${slug}-ad` },
    });
    const erp = await tx.targetSystem.create({
      data: { tenantId, name: 'ERP', config: { url: 'ldaps://erp.example.test', tlsMode: 'ldaps' }, secretName: `${slug}-erp` },
    });
    const ent: Record<string, string> = {};
    for (const [name, system] of [
      ['fin-read', target.id],
      ['fin-write', target.id],
      ['all-staff', target.id],
      ['pay-raise', target.id],
      ['pay-approve', target.id],
      ['legal-docs', target.id],
      ['oslo-vpn', target.id],
      ['fin-admin', erp.id],
    ] as const) {
      const e = await tx.entitlement.create({
        data: { tenantId, targetSystemId: system, externalId: `${slug}-${name}`, type: 'group', displayName: name },
      });
      ent[name] = e.id;
    }
    const entitlement = (name: string, systemId = target.id) => ({
      systemKind: 'targetSystem',
      systemId,
      kind: 'targetEntitlement',
      id: ent[name]!,
      name,
    });

    const root = await tx.orgUnit.create({ data: { tenantId, name: 'Root' } });
    const financeUnit = await tx.orgUnit.create({ data: { tenantId, name: 'Finance', parentId: root.id } });
    const paymentsUnit = await tx.orgUnit.create({ data: { tenantId, name: 'Payments', parentId: root.id } });

    const financeIds = await people(tx, tenantId, 'Fin', 12, { department: 'Finance' }, {
      orgUnitId: financeUnit.id,
      withLogin: true,
    });
    const paymentsIds = await people(tx, tenantId, 'Pay', 10, { department: 'Payments' }, {
      orgUnitId: paymentsUnit.id,
      withLogin: true,
    });
    const legalIds = await people(tx, tenantId, 'Law', 3, { department: 'Legal' });
    const engOslo = await people(tx, tenantId, 'EngO', 10, { department: 'Engineering', location: 'Oslo' });
    await people(tx, tenantId, 'EngB', 10, { department: 'Engineering', location: 'Bergen' });
    await people(tx, tenantId, 'SalO', 10, { department: 'Sales', location: 'Oslo' });
    await people(tx, tenantId, 'SalB', 10, { department: 'Sales', location: 'Bergen' });

    const group = await tx.group.create({ data: { tenantId, name: 'finance-team' } });
    const app = await tx.application.create({ data: { tenantId, name: 'Expenses', slug: `${slug}-expenses` } });

    for (const [i, id] of financeIds.entries()) {
      await hold(tx, s, id, entitlement('all-staff'), 'rule');
      if (i < 11) await hold(tx, s, id, entitlement('fin-read'), i % 2 === 0 ? 'direct' : 'unexplained');
      if (i < 10) await hold(tx, s, id, entitlement('fin-write'), 'request');
      if (i < 11) {
        await hold(tx, s, id, { systemKind: 'syntraInternal', systemId: 'syntra', kind: 'syntraGroup', id: group.id, name: 'finance-team' }, 'groupDirect');
        await hold(tx, s, id, { systemKind: 'syntraInternal', systemId: 'syntra', kind: 'application', id: app.id, name: 'Expenses' }, 'direct');
        await hold(tx, s, id, entitlement('fin-admin', erp.id), 'direct', true);
      }
    }
    for (const [i, id] of paymentsIds.entries()) {
      if (i < 9) await hold(tx, s, id, entitlement('pay-raise'), 'unexplained');
      if (i >= 8) await hold(tx, s, id, entitlement('pay-approve'), 'direct');
    }
    for (const id of legalIds) await hold(tx, s, id, entitlement('legal-docs'), 'unexplained');
    for (const id of engOslo) await hold(tx, s, id, entitlement('oslo-vpn'), 'unexplained');

    await tx.resourceClassification.create({
      data: { tenantId, systemId: erp.id, resourceKind: 'targetEntitlement', resourceId: ent['fin-admin']!, privileged: true },
    });

    const owner = financeIds[0]!;
    const raise = await tx.businessFunction.create({ data: { tenantId, name: 'Raise payments', ownerPersonId: owner } });
    const approve = await tx.businessFunction.create({ data: { tenantId, name: 'Approve payments', ownerPersonId: owner } });
    await tx.businessFunctionResource.create({
      data: { tenantId, functionId: raise.id, systemId: target.id, resourceKind: 'targetEntitlement', resourceId: ent['pay-raise']! },
    });
    await tx.businessFunctionResource.create({
      data: { tenantId, functionId: approve.id, systemId: target.id, resourceKind: 'targetEntitlement', resourceId: ent['pay-approve']! },
    });
    await tx.sodRule.create({
      data: {
        tenantId,
        name: 'Raise and approve',
        functionAId: raise.id,
        functionBId: approve.id,
        severity: 'high',
        rationale: 'One person must not raise and approve a payment.',
      },
    });

    return {
      tenantId,
      snapshotId: snapshot.id,
      targetId: target.id,
      erpId: erp.id,
      ent,
      groupId: group.id,
      appId: app.id,
      financeUnitId: financeUnit.id,
      financeIds,
      paymentsIds,
    };
  });
}

async function run(tenantId: string) {
  const started = await startRoleMiningRun(tenantId, { actorUserId: null, trigger: 'manual', now: NOW });
  const result = await executeRoleMiningRun(tenantId, started.id, { now: NOW });
  const overview = await withTenant(tenantId, (tx) => roleMiningOverview(tx));
  return { result, overview, runId: started.id };
}

const names = (s: { resources: { resourceName: string }[] }) => s.resources.map((r) => r.resourceName);

beforeEach(async () => {
  await resetDatabase();
  A = await seed('alpha');
  B = await seed('bravo');
});

describe('role mining over a seeded tenant', () => {
  it('finds exactly the suggestions the seed implies', async () => {
    const { result, overview } = await run(A.tenantId);
    expect(result.status).toBe('complete');

    const described = overview.suggestions.map((s) => `${s.kind} ${s.conditionKey} ${names(s).join('+')}`).sort();
    expect(described).toEqual(
      [
        'appAssignment orgUnit=' + A.financeUnitId + ' Expenses',
        'businessRule contract.department=engineering&contract.location=oslo oslo-vpn',
        'businessRule contract.department=finance fin-admin',
        'businessRule contract.department=finance fin-read+fin-write',
        'businessRule contract.department=payments pay-raise',
        'groupRule contract.department=finance finance-team',
      ].sort(),
    );
    expect(overview.run?.populationCount).toBe(12 + 10 + 3 + 40);
  });

  it('reports the numbers of a merged suggestion and how holders hold it', async () => {
    const { overview } = await run(A.tenantId);
    const finance = overview.suggestions.find(
      (s) => s.kind === 'businessRule' && s.systemId === A.targetId && s.conditionKey === 'contract.department=finance',
    )!;
    expect(finance.matchCount).toBe(12);
    expect(finance.condition).toEqual({ all: [{ field: 'contract.department', op: 'equals', value: 'Finance' }] });
    const [read, write] = finance.resources;
    expect(read).toMatchObject({ resourceName: 'fin-read', holders: 11, lacking: 1 });
    expect(read!.via).toEqual({ rule: 0, request: 0, direct: 6, source: 0, unexplained: 5 });
    expect(write).toMatchObject({ resourceName: 'fin-write', holders: 10, lacking: 2 });
    expect(write!.via.request).toBe(10);
    // Fin11 lacks both, Fin10 lacks fin-write: two people would gain something.
    expect(finance.gainCount).toBe(2);
    expect(finance.blockedReason).toBeNull();

    const gain = await withTenant(A.tenantId, (tx) => suggestionPeople(tx, finance.id, { show: 'gain', now: NOW }));
    expect(gain.total).toBe(2);
    expect(gain.people.map((p) => p.displayName)).toEqual(['Fin10 Person', 'Fin11 Person']);
    expect(gain.people[0]!.holds).toEqual({ [A.ent['fin-read']!]: 'direct', [A.ent['fin-write']!]: null });
  });

  it('suggests nothing for access a rule already explains', async () => {
    const { overview } = await run(A.tenantId);
    const all = overview.suggestions.flatMap(names);
    expect(all).not.toContain('all-staff');
  });

  it('suggests nothing for a group below the minimum size', async () => {
    const { overview } = await run(A.tenantId);
    expect(overview.suggestions.flatMap(names)).not.toContain('legal-docs');

    // The same three people pass once the minimum allows three.
    await updateRoleMiningSettings(A.tenantId, null, { minGroupSize: 3, minSupport: 3 });
    const again = await run(A.tenantId);
    expect(again.overview.suggestions.flatMap(names)).toContain('legal-docs');
  });

  it('offers the broader rule: a pair only when neither attribute passes alone', async () => {
    const { overview } = await run(A.tenantId);
    const vpn = overview.suggestions.filter((s) => names(s).includes('oslo-vpn'));
    expect(vpn).toHaveLength(1);
    expect(vpn[0]!.condition).toEqual({
      all: [
        { field: 'contract.department', op: 'equals', value: 'Engineering' },
        { field: 'contract.location', op: 'equals', value: 'Oslo' },
      ],
    });
    // The org unit above Finance does not pass, so Finance is the unit offered.
    const app = overview.suggestions.find((s) => s.kind === 'appAssignment')!;
    expect(app.condition).toEqual({ orgUnitId: A.financeUnitId, orgUnitName: 'Finance' });
  });

  it('flags a segregation-of-duties conflict and refuses to open it', async () => {
    const { overview } = await run(A.tenantId);
    const raise = overview.suggestions.find((s) => names(s).includes('pay-raise'))!;
    expect(raise.blockedReason).toBe('sod_conflict');
    expect(raise.sodConflicts).toEqual([
      expect.objectContaining({ ruleName: 'Raise and approve', severity: 'high', people: 1 }),
    ]);
    await expect(
      withTenant(A.tenantId, (tx) => openSuggestion(tx, raise.id, null)),
    ).rejects.toMatchObject({ code: 'blocked' });
  });

  it('flags a privileged resource and refuses to open it', async () => {
    const { overview } = await run(A.tenantId);
    const admin = overview.suggestions.find((s) => names(s).includes('fin-admin'))!;
    expect(admin.systemId).toBe(A.erpId);
    expect(admin.privileged).toBe(true);
    expect(admin.blockedReason).toBe('privileged');
    await expect(
      withTenant(A.tenantId, (tx) => openSuggestion(tx, admin.id, null)),
    ).rejects.toBeInstanceOf(RoleMiningRefusedError);
  });

  it('opens a suggestion as a prefill for the ordinary editor, and audits it', async () => {
    const { overview } = await run(A.tenantId);
    const finance = overview.suggestions.find(
      (s) => s.systemId === A.targetId && s.conditionKey === 'contract.department=finance',
    )!;
    const prefill = await withTenant(A.tenantId, (tx) => openSuggestion(tx, finance.id, null));
    expect(prefill).toEqual({
      kind: 'businessRule',
      targetSystemId: A.targetId,
      name: 'Finance',
      condition: { all: [{ field: 'contract.department', op: 'equals', value: 'Finance' }] },
      entitlementIds: [A.ent['fin-read'], A.ent['fin-write']],
      grantsAccount: true,
    });
    const group = overview.suggestions.find((s) => s.kind === 'groupRule')!;
    expect(await withTenant(A.tenantId, (tx) => openSuggestion(tx, group.id, null))).toMatchObject({
      kind: 'groupRule',
      groupId: A.groupId,
    });
    const app = overview.suggestions.find((s) => s.kind === 'appAssignment')!;
    expect(await withTenant(A.tenantId, (tx) => openSuggestion(tx, app.id, null))).toEqual({
      kind: 'appAssignment',
      applicationId: A.appId,
      orgUnitId: A.financeUnitId,
      orgUnitName: 'Finance',
    });

    const events = await withTenant(A.tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'govern.role_mining.suggestion_open' } }),
    );
    expect(events).toHaveLength(3);
    // Nothing was created by the analysis or by opening it.
    expect(await withTenant(A.tenantId, (tx) => tx.businessRule.count())).toBe(0);
    expect(await withTenant(A.tenantId, (tx) => tx.appAssignment.count())).toBe(0);
  });

  it('remembers a dismissal, so the next run does not return it', async () => {
    const first = await run(A.tenantId);
    const finance = first.overview.suggestions.find(
      (s) => s.systemId === A.targetId && s.conditionKey === 'contract.department=finance',
    )!;
    await withTenant(A.tenantId, (tx) =>
      dismissSuggestion(tx, finance.id, { actorUserId: null, reason: 'Finance access is requested per person.' }),
    );
    // Gone from the current list at once.
    const now = await withTenant(A.tenantId, (tx) => roleMiningOverview(tx));
    expect(now.suggestions.find((s) => s.id === finance.id)).toBeUndefined();

    const second = await run(A.tenantId);
    expect(
      second.overview.suggestions.find((s) => s.systemId === A.targetId && s.conditionKey === 'contract.department=finance'),
    ).toBeUndefined();
    expect(second.overview.run?.suppressedCount).toBe(2);

    const audit = await withTenant(A.tenantId, (tx) =>
      tx.auditEvent.findFirst({ where: { action: 'govern.role_mining.suggestion_dismiss' } }),
    );
    expect(audit?.payload).toMatchObject({ reason: 'Finance access is requested per person.' });

    // Restoring it lets the next run suggest it again.
    const dismissal = await withTenant(A.tenantId, (tx) =>
      tx.roleMiningDismissal.findFirstOrThrow({ where: { resourceName: 'fin-read' } }),
    );
    await withTenant(A.tenantId, (tx) => restoreDismissal(tx, dismissal.id, null));
    const third = await run(A.tenantId);
    const back = third.overview.suggestions.find(
      (s) => s.systemId === A.targetId && s.conditionKey === 'contract.department=finance',
    )!;
    expect(names(back)).toEqual(['fin-read']);
  });

  it('refuses a second run while one is queued', async () => {
    await startRoleMiningRun(A.tenantId, { actorUserId: null, trigger: 'manual', now: NOW });
    await expect(
      startRoleMiningRun(A.tenantId, { actorUserId: null, trigger: 'manual', now: NOW }),
    ).rejects.toMatchObject({ code: 'run_in_progress' });
  });

  it('fails a run with a plain message when there is no complete snapshot', async () => {
    await withTenant(A.tenantId, (tx) => tx.accessSnapshot.updateMany({ data: { status: 'failed' } }));
    const { result, overview } = await run(A.tenantId);
    expect(result.status).toBe('failed');
    expect(overview.latestRun?.error).toBe(
      'No complete snapshot. Build one under Snapshots, then run the analysis again.',
    );
  });

  it('runs after a snapshot only when the tenant turned it on', async () => {
    expect(await runRoleMiningAfterSnapshot(A.tenantId, { now: NOW })).toEqual({ status: 'disabled', suggestions: 0 });
    await updateRoleMiningSettings(A.tenantId, null, { runAfterSnapshot: true });
    expect(await runRoleMiningAfterSnapshot(A.tenantId, { now: NOW })).toEqual({ status: 'complete', suggestions: 6 });
  });
});

describe('role mining and tenant isolation', () => {
  it('counts only the running tenant, and writes nothing to the other', async () => {
    const { overview } = await run(A.tenantId);
    const finance = overview.suggestions.find(
      (s) => s.systemId === A.targetId && s.conditionKey === 'contract.department=finance',
    )!;
    // Tenant B has the same twelve people; they are not in A's count.
    expect(finance.matchCount).toBe(12);
    expect(JSON.stringify(overview)).not.toContain(B.targetId);

    expect(await withTenant(B.tenantId, (tx) => tx.roleMiningRun.count())).toBe(0);
    expect(await withTenant(B.tenantId, (tx) => tx.roleMiningSuggestion.count())).toBe(0);
    await expect(
      withTenant(B.tenantId, (tx) => suggestionPeople(tx, finance.id, { show: 'all', now: NOW })),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      withTenant(B.tenantId, (tx) => dismissSuggestion(tx, finance.id, { actorUserId: null, reason: 'x' })),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('does nothing when another tenant runs this tenant\'s run id', async () => {
    const started = await startRoleMiningRun(B.tenantId, { actorUserId: null, trigger: 'manual', now: NOW });
    expect(await executeRoleMiningRun(A.tenantId, started.id, { now: NOW })).toEqual({
      status: 'skipped',
      suggestions: 0,
    });
    const still = await withTenant(B.tenantId, (tx) => tx.roleMiningRun.findUniqueOrThrow({ where: { id: started.id } }));
    expect(still.status).toBe('queued');
  });
});
