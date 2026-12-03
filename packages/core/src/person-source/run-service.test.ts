import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { FakePersonSource } from '@syntra/connectors/testing';
import { localMasterKeyProvider } from '../vault/master-key.js';
import { createPersonSource, setPersonMappings } from './source-service.js';
import { PERSON_IMPORT_APPLY_ORDER, applyImportRun, previewImportRun } from './run-service.js';
import { listDuplicateReviews, resolveDuplicateReview, unlinkPersonSourceIdentity } from './duplicate-review.js';

const provider = localMasterKeyProvider(Buffer.alloc(32, 7));

const connectorFor = vi.hoisted(() => vi.fn());
vi.mock('@syntra/connectors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@syntra/connectors')>()),
  personSourceConnectorFor: connectorFor,
}));

/**
 * Holds each apply, once it has read the run's proposed changes, until
 * `held` applies have read them. The wait is after that read's transaction
 * has committed and before the first change's begins, so no transaction or
 * connection is held while waiting, and both applies hold the same rows as
 * `proposed` before either writes.
 */
const barrier = vi.hoisted(() => ({ held: 0, arrived: 0, release: () => {}, gate: Promise.resolve() }));
vi.mock('@syntra/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@syntra/db')>();
  /** The result of `applyImportRun`'s read: change rows, all `proposed`. */
  const isProposedChanges = (value: unknown) =>
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((row) => typeof row === 'object' && row !== null && 'changeType' in row && 'recordType' in row && row.status === 'proposed');
  return {
    ...real,
    withTenant: async (...args: Parameters<typeof real.withTenant>) => {
      const result = await real.withTenant(...args);
      if (barrier.arrived < barrier.held && isProposedChanges(result)) {
        barrier.arrived += 1;
        if (barrier.arrived === barrier.held) barrier.release();
        await barrier.gate;
      }
      return result;
    },
  };
});
const holdApplies = (count: number) => {
  barrier.held = count;
  barrier.arrived = 0;
  barrier.gate = new Promise<void>((resolve) => { barrier.release = resolve; });
};

/**
 * Two applies of one run that both read its changes as `proposed`. The second
 * starts once the first holds the run `applying` and has read its changes, so
 * it takes the resume path rather than losing the transition.
 */
async function raceApplies(runId: string) {
  holdApplies(2);
  const first = applyImportRun(tenantId, runId);
  while (barrier.arrived === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  return Promise.all([first, applyImportRun(tenantId, runId)]);
}

const rules = [
  { recordType: 'person' as const, sourceColumn: 'employeeId', targetField: 'externalId', transform: 'trim' as const, isCorrelation: true },
  { recordType: 'person' as const, sourceColumn: 'firstName', targetField: 'givenName', transform: 'trim' as const, isCorrelation: false },
  { recordType: 'person' as const, sourceColumn: 'lastName', targetField: 'familyName', transform: 'trim' as const, isCorrelation: false },
  { recordType: 'contract' as const, sourceColumn: 'hireDate', targetField: 'startDate', transform: 'none' as const, isCorrelation: false },
  { recordType: 'contract' as const, sourceColumn: 'dept', targetField: 'department', transform: 'none' as const, isCorrelation: false },
  { recordType: 'contract' as const, sourceColumn: 'leaveDate', targetField: 'endDate', transform: 'none' as const, isCorrelation: false },
];

function row(employeeId: string, over: Record<string, string> = {}) {
  return {
    externalId: `row-${employeeId}`,
    fields: {
      employeeId,
      firstName: 'Ada',
      lastName: 'Lovelace',
      hireDate: '2026-01-05',
      dept: 'Research',
      ...over,
    },
    contracts: [],
  };
}

let tenantId: string;
let sourceId: string;

beforeEach(async () => {
  await resetDatabase();
  connectorFor.mockReset();
  barrier.held = 0;
  const tenant = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
  tenantId = tenant.id;
  const source = await withTenant(tenantId, async (tx) => {
    const created = await createPersonSource(tx, provider, {
      name: 'HR',
      type: 'sftpDelimited',
      feedMode: 'snapshot',
      config: { host: 'hr.test', username: 'u', remotePath: '/f.csv' },
      credential: 'x',
    });
    await setPersonMappings(tx, created.id, rules);
    return created;
  });
  sourceId = source.id;
});

const changesOf = (runId: string) =>
  withTenant(tenantId, (tx) => tx.personImportChange.findMany({ where: { runId } }));

describe('previewImportRun', () => {
  it('leaves a run alone when its job is delivered again', async () => {
    // A redelivered job finds its run past `queued`. Previewing it again would
    // reset it to `running` and write its proposed changes a second time.
    connectorFor.mockReturnValue(new FakePersonSource([row('e1'), row('e2')]));
    const queued = await withTenant(tenantId, (tx) =>
      tx.personImportRun.create({ data: { tenantId, sourceId, status: 'queued' } }),
    );

    const first = await previewImportRun(tenantId, provider, sourceId, queued.id);
    expect(first.status).toBe('previewed');
    const proposed = (await changesOf(queued.id)).length;
    expect(proposed).toBeGreaterThan(0);
    connectorFor.mockClear();

    expect(await previewImportRun(tenantId, provider, sourceId, queued.id)).toEqual(first);
    expect((await changesOf(queued.id)).length).toBe(proposed);

    await applyImportRun(tenantId, first.id);
    const applied = await withTenant(tenantId, (tx) => tx.personImportRun.findUniqueOrThrow({ where: { id: queued.id } }));
    expect(await previewImportRun(tenantId, provider, sourceId, queued.id)).toEqual(applied);

    await withTenant(tenantId, (tx) => tx.personImportRun.update({ where: { id: queued.id }, data: { status: 'running' } }));
    expect((await previewImportRun(tenantId, provider, sourceId, queued.id)).status).toBe('running');
    expect(connectorFor).not.toHaveBeenCalled();
  });

  it('enforces an active department catalog without changing ungoverned fields', async () => {
    await withTenant(tenantId, (tx) => tx.identityReferenceValue.create({
      data: {
        tenantId,
        kind: 'department',
        value: 'Research',
        normalizedValue: 'research',
      },
    }));
    connectorFor.mockReturnValue(new FakePersonSource([
      row('approved', { dept: '  RESEARCH  ' }),
      row('rejected', { dept: 'Finance' }),
    ]));

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(1);
    expect(run.mappingFailureReasons).toEqual(expect.arrayContaining([
      'Employee "rejected" has unapproved reference values: department "Finance"',
    ]));
    const changes = await changesOf(run.id);
    expect(changes.some((change) => change.externalId === 'approved')).toBe(true);
    expect(changes.some((change) => change.externalId === 'rejected')).toBe(false);
  });

  it('does not enforce a reference kind until it has an active value', async () => {
    await withTenant(tenantId, (tx) => tx.identityReferenceValue.create({
      data: {
        tenantId,
        kind: 'department',
        value: 'Research',
        normalizedValue: 'research',
        active: false,
      },
    }));
    connectorFor.mockReturnValue(new FakePersonSource([row('employee', { dept: 'Finance' })]));

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(0);
    expect((await changesOf(run.id)).some((change) => change.externalId === 'employee')).toBe(true);
  });

  it('withholds every occurrence of a duplicate employee identifier', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([
      row('duplicate', { firstName: 'Ada' }),
      row('duplicate', { firstName: 'Grace' }),
    ]));

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(2);
    expect(run.mappingFailureReasons).toEqual(expect.arrayContaining([
      'Employee ID "duplicate" appears more than once. All its rows were withheld.',
    ]));
    expect(await changesOf(run.id)).toEqual([]);
  });

  it('withholds an employee whose manager identifier is not in the source namespace', async () => {
    await withTenant(tenantId, (tx) => setPersonMappings(tx, sourceId, [
      ...rules,
      { recordType: 'contract', sourceColumn: 'managerId', targetField: 'managerExternalId', transform: 'trim', isCorrelation: false },
    ]));
    connectorFor.mockReturnValue(new FakePersonSource([
      row('employee', { managerId: 'missing-manager' }),
    ]));

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(1);
    expect(run.mappingFailureReasons).toEqual(expect.arrayContaining([
      'Employee "employee" has unknown manager IDs: missing-manager',
    ]));
    expect(await changesOf(run.id)).toEqual([]);
  });

  it('accepts a manager included in the same feed', async () => {
    await withTenant(tenantId, (tx) => setPersonMappings(tx, sourceId, [
      ...rules,
      { recordType: 'contract', sourceColumn: 'managerId', targetField: 'managerExternalId', transform: 'trim', isCorrelation: false },
    ]));
    connectorFor.mockReturnValue(new FakePersonSource([
      row('manager'),
      row('employee', { managerId: 'manager' }),
    ]));

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(0);
    expect((await changesOf(run.id)).filter((change) => change.changeType === 'create_person')).toHaveLength(2);
    await applyImportRun(tenantId, run.id);
    const employee = await withTenant(tenantId, (tx) => tx.personSourceLink.findUniqueOrThrow({
      where: { sourceId_externalId: { sourceId, externalId: 'employee' } },
      include: { person: { include: { contracts: true } } },
    }));
    const manager = await withTenant(tenantId, (tx) => tx.personSourceLink.findUniqueOrThrow({
      where: { sourceId_externalId: { sourceId, externalId: 'manager' } },
    }));
    expect(employee.person.contracts[0]?.managerPersonId).toBe(manager.personId);
  });

  it('links a source identity to an existing survivor without merging people', async () => {
    const actor = await withTenant(tenantId, async (tx) => {
      await setPersonMappings(tx, sourceId, [
        ...rules,
        { recordType: 'person', sourceColumn: 'email', targetField: 'businessEmail', transform: 'lowercase', isCorrelation: false },
      ]);
      await tx.person.create({
        data: { tenantId, givenName: 'Existing', familyName: 'Person', businessEmail: 'ada@example.test' },
      });
      return (await tx.user.create({ data: { tenantId, login: 'reviewer', email: 'reviewer@example.test', displayName: 'Reviewer' } })).id;
    });
    connectorFor.mockReturnValue(new FakePersonSource([row('new-1', { email: 'ADA@example.test' })]));

    const run = await previewImportRun(tenantId, provider, sourceId);
    expect(run.status).toBe('blocked');
    expect(run.requiresConfirmation).toBe(false);
    const reviews = await listDuplicateReviews(tenantId);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]?.change.status).toBe('needs_review');

    await resolveDuplicateReview(tenantId, reviews[0]!.id, actor, 'link_existing', 'Confirmed this is the existing employee');
    const restored = await withTenant(tenantId, (tx) => tx.personImportRun.findUniqueOrThrow({ where: { id: run.id } }));
    expect(restored.status).toBe('previewed');
    expect((await changesOf(run.id)).find((change) => change.changeType === 'create_person')?.status).toBe('skipped');
    expect(await listDuplicateReviews(tenantId)).toEqual([]);
    expect(await listDuplicateReviews(tenantId, 'resolved')).toHaveLength(1);
    await applyImportRun(tenantId, run.id);
    const state = await withTenant(tenantId, async (tx) => ({
      persons: await tx.person.count(),
      links: await tx.personSourceLink.findMany({ where: { sourceId } }),
      contracts: await tx.contract.count(),
    }));
    expect(state.persons).toBe(1);
    expect(state.links).toHaveLength(1);
    expect(state.contracts).toBe(1);
    await unlinkPersonSourceIdentity(tenantId, state.links[0]!.id, actor, 'HR identity was linked to the wrong survivor');
    const afterUnlink = await withTenant(tenantId, async (tx) => ({
      persons: await tx.person.count(),
      links: await tx.personSourceLink.count({ where: { sourceId } }),
      audit: await tx.auditEvent.findFirst({ where: { action: 'person_source.link.remove' } }),
    }));
    expect(afterUnlink.persons).toBe(1);
    expect(afterUnlink.links).toBe(0);
    expect(afterUnlink.audit).not.toBeNull();
  });

  it('creates persons and contracts on a first run, and applies them', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));

    const run = await previewImportRun(tenantId, provider, sourceId);
    expect(run.status).toBe('previewed');
    expect(run.recordsRead).toBe(2);

    await applyImportRun(tenantId, run.id);

    const persons = await withTenant(tenantId, (tx) =>
      tx.person.findMany({ include: { contracts: true }, orderBy: { externalId: 'asc' } }),
    );
    expect(persons).toHaveLength(2);
    expect(persons[0]?.sourceId).toBe(sourceId);
    expect(persons[0]?.contracts).toHaveLength(1);
    expect(persons[0]?.contracts[0]?.department).toBe('Research');
  });

  it('proposes nothing on a second run over the same file', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    const second = await previewImportRun(tenantId, provider, sourceId);
    expect(await changesOf(second.id)).toEqual([]);
  });

  /**
   * The record was returned, so it is read. It could not be mapped, so it is
   * excluded. It is NOT absent, so nobody is departed for it -- which is what
   * stops a column rename at the HR vendor reading as a redundancy.
   */
  it('counts a mapping failure as read and departs nobody for it', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    connectorFor.mockReturnValue(
      new FakePersonSource([{ ...row('1'), readFailure: 'the row was truncated' }]),
    );
    const second = await previewImportRun(tenantId, provider, sourceId);

    expect(second.recordsRead).toBe(1);
    expect(second.mappingFailures).toBe(1);
    expect(second.personsAbsent).toBe(0);
    expect(second.mappingFailureReasons[0]).toMatch(/truncated/);
    expect(await changesOf(second.id)).toEqual([]);
  });

  /**
   * The renamed-column catastrophe, end to end. Every row fails to map because
   * the correlation column is gone, so no failure names anybody -- and the run
   * proposes no leaver at all rather than departing the entire register.
   */
  it('departs nobody when the correlation column disappears', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([row('1'), row('2'), row('3'), row('4'), row('5')]),
    );
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    // The vendor renamed employeeId, so every row loses its correlation value
    // and every failure's anchor is the connector's row placeholder.
    connectorFor.mockReturnValue(
      new FakePersonSource(
        ['1', '2', '3', '4', '5'].map((id) => {
          const r = row(id);
          const { employeeId: _gone, ...rest } = r.fields;
          return { ...r, fields: { ...rest, staffNumber: id } };
        }),
      ),
    );
    const second = await previewImportRun(tenantId, provider, sourceId);

    expect(second.recordsRead).toBe(5);
    expect(second.mappingFailures).toBe(5);
    expect(second.personsAbsent).toBe(0);
    expect(await changesOf(second.id)).toEqual([]);
    expect(second.mappingFailureReasons.join(' ')).toMatch(/No leavers are proposed/);

    const stillHere = await withTenant(tenantId, (tx) =>
      tx.person.count({ where: { status: 'active' } }),
    );
    expect(stillHere).toBe(5);
  });

  /**
   * The narrow case still works: one bad row among good ones excludes only the
   * person that row was about, and everybody else's departure is proposed.
   */
  it('excludes only the person whose row failed, and departs the rest', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([row('1'), row('2'), row('3'), row('4'), row('5')]),
    );
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    // 1 has an unreadable date -- attributable, so excluded. 5 is simply gone.
    connectorFor.mockReturnValue(
      new FakePersonSource([
        row('1', { hireDate: 'not-a-date' }),
        row('2'),
        row('3'),
        row('4'),
      ]),
    );
    const second = await previewImportRun(tenantId, provider, sourceId);

    expect(second.mappingFailures).toBe(1);
    expect(second.personsAbsent).toBe(1);
    const departures = (await changesOf(second.id)).filter(
      (c) => c.changeType === 'depart_person',
    );
    expect(departures.map((c) => c.externalId)).toEqual(['5']);
  });

  it('blocks a run that read nothing, and refuses to apply it', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    expect(run.status).toBe('blocked');
    expect(run.requiresConfirmation).toBe(false);
    expect(run.blockedReason).toMatch(/returned no records/);

    await expect(applyImportRun(tenantId, run.id, { confirm: true })).rejects.toThrow(
      /blocked/,
    );
  });

  /**
   * A read that gives out partway fails the run. It must never become a
   * snapshot in which everyone unread is absent.
   */
  it('fails the run when the read throws, and proposes nothing', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([row('1')], { failWith: new Error('connection reset') }),
    );
    const run = await previewImportRun(tenantId, provider, sourceId);
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/connection reset/);
    expect(await changesOf(run.id)).toEqual([]);
  });

  it('departs a person absent from a later snapshot', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([row('1'), row('2'), row('3'), row('4'), row('5')]),
    );
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    // One of five is 20%, over the default 10% threshold, so it needs
    // confirming -- which is the realistic shape of a single leaver.
    connectorFor.mockReturnValue(
      new FakePersonSource([row('1'), row('2'), row('3'), row('4')]),
    );
    const second = await previewImportRun(tenantId, provider, sourceId);
    expect(second.personsAbsent).toBe(1);
    await applyImportRun(tenantId, second.id, { confirm: true });

    const gone = await withTenant(tenantId, (tx) =>
      tx.person.findFirst({ where: { externalId: '5' } }),
    );
    expect(gone?.status).toBe('inactive');
    expect(gone?.statusReason).toMatch(/not in the file/);
    // Never departureOverride: that means a human knew something the contract
    // table did not, and an import knows only that a row was missing.
    expect(gone?.departureOverride).toBeNull();
  });

  it('never departs a person the source does not own', async () => {
    await withTenant(tenantId, (tx) =>
      tx.person.create({
        data: { tenantId, givenName: 'Hand', familyName: 'Made', externalId: '99' },
      }),
    );
    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, run.id);

    const untouched = await withTenant(tenantId, (tx) =>
      tx.person.findFirst({ where: { externalId: '99' } }),
    );
    expect(untouched?.status).toBe('active');
    expect(untouched?.sourceId).toBeNull();
  });

  it('proposes no departure at all when the source is a delta feed', async () => {
    await withTenant(tenantId, (tx) =>
      tx.personSource.update({ where: { id: sourceId }, data: { feedMode: 'delta' } }),
    );
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const second = await previewImportRun(tenantId, provider, sourceId);
    const departures = (await changesOf(second.id)).filter(
      (c) => c.changeType === 'depart_person',
    );
    expect(departures).toEqual([]);
    expect(second.personsAbsent).toBe(0);
  });

  it('ends a contract the file gave an end date', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    connectorFor.mockReturnValue(
      new FakePersonSource([row('1', { leaveDate: '2026-06-30' })]),
    );
    const second = await previewImportRun(tenantId, provider, sourceId);
    const changes = await changesOf(second.id);
    expect(changes.map((c) => c.changeType)).toEqual(['end_contract']);

    await applyImportRun(tenantId, second.id, { confirm: true });
    const contract = await withTenant(tenantId, (tx) => tx.contract.findFirst({}));
    expect(contract?.endDate?.toISOString().slice(0, 10)).toBe('2026-06-30');
  });

  it('reactivates a person who reappears in a later file', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const second = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, second.id, { confirm: true });

    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    const third = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, third.id);

    const back = await withTenant(tenantId, (tx) =>
      tx.person.findFirst({ where: { externalId: '2' } }),
    );
    expect(back?.status).toBe('active');
    expect(back?.statusReason).toBeNull();
  });
});

describe('applyImportRun', () => {
  it('applies a change ONCE when two applies hold the same proposed rows', async () => {
    // An administrator resuming an apply that is still running, or a
    // redelivered job: both read every change as `proposed` before either
    // writes.
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    const proposed = await changesOf(run.id);
    expect(proposed.length).toBeGreaterThan(1);

    const results = await raceApplies(run.id);

    const after = await changesOf(run.id);
    expect(after.every((change) => change.status === 'applied')).toBe(true);
    expect(results.reduce((sum, result) => sum + result.applied, 0)).toBe(proposed.length);
    expect(results.every((result) => result.failed === 0)).toBe(true);
    expect(await withTenant(tenantId, (tx) => tx.person.count())).toBe(2);
    const events = await withTenant(tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: { in: proposed.map((change) => `person_import.${change.changeType}`) } } }),
    );
    expect(events).toHaveLength(proposed.length);
  });

  it('writes and audits an update ONCE when two applies hold it', async () => {
    // An update succeeds a second time, so without the claim both applies
    // write it and the audit trail says it happened twice.
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    await applyImportRun(tenantId, (await previewImportRun(tenantId, provider, sourceId)).id);
    connectorFor.mockReturnValue(new FakePersonSource([row('1', { firstName: 'Ida' }), row('2', { firstName: 'Ida' })]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    const proposed = await changesOf(run.id);
    expect(proposed.map((change) => change.changeType)).toEqual(['update_person', 'update_person']);

    const results = await raceApplies(run.id);

    expect(results.reduce((sum, result) => sum + result.applied, 0)).toBe(2);
    expect((await changesOf(run.id)).every((change) => change.status === 'applied')).toBe(true);
    const events = await withTenant(tenantId, (tx) =>
      tx.auditEvent.count({ where: { action: 'person_import.update_person' } }),
    );
    expect(events).toBe(2);
  });

  it('refuses a blocked run without confirmation and accepts it with one', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);

    // Both gone at once: 2 of 2 is 100%, far over the 10% threshold.
    connectorFor.mockReturnValue(new FakePersonSource([row('3')]));
    const second = await previewImportRun(tenantId, provider, sourceId);
    expect(second.status).toBe('blocked');
    expect(second.requiresConfirmation).toBe(true);

    await expect(applyImportRun(tenantId, second.id)).rejects.toThrow(/blocked/);

    const confirmer = '11111111-1111-1111-1111-111111111111';
    await applyImportRun(tenantId, second.id, { confirm: true, confirmedBy: confirmer });

    const run = await withTenant(tenantId, (tx) =>
      tx.personImportRun.findUnique({ where: { id: second.id } }),
    );
    expect(run?.confirmedBy).toBe(confirmer);
  });

  /**
   * A run that applied half of itself must not read as complete, and one
   * whose every change failed must not read as a success. `sync` calls that
   * `partially_applied`; so does this.
   */
  it('reports a partial apply as partially applied', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    const creates = (await changesOf(run.id)).filter(
      (c) => c.changeType === 'create_person',
    );
    await applyImportRun(tenantId, run.id, { only: [creates[0]!.id] });

    const after = await withTenant(tenantId, (tx) =>
      tx.personImportRun.findUnique({ where: { id: run.id } }),
    );
    expect(after?.status).toBe('partially_applied');
    expect(after?.finishedAt).not.toBeNull();
  });

  it('reports a fully applied run as applied', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, run.id);

    const after = await withTenant(tenantId, (tx) =>
      tx.personImportRun.findUnique({ where: { id: run.id } }),
    );
    expect(after?.status).toBe('applied');
  });

  /**
   * The knock-on the status change could have caused: `previewImportRun`
   * looks for a previously applied run to decide whether the drop guard has a
   * baseline. A source that applied half a run has still applied, and
   * treating it as never-applied would skip that guard on the next run.
   */
  it('still guards the next run after a partial apply', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([row('1'), row('2'), row('3'), row('4'), row('5')]),
    );
    const first = await previewImportRun(tenantId, provider, sourceId);
    const creates = (await changesOf(first.id)).filter(
      (c) => c.changeType === 'create_person',
    );
    // Everything but one, so the run is partially applied on purpose.
    await applyImportRun(tenantId, first.id, {
      only: creates.slice(0, 4).map((c) => c.id),
    });

    // Now everybody vanishes. The guard must still have a baseline to refuse
    // against.
    connectorFor.mockReturnValue(new FakePersonSource([row('9')]));
    const second = await previewImportRun(tenantId, provider, sourceId);
    expect(second.status).toBe('blocked');
    expect(second.requiresConfirmation).toBe(true);
  });

  it('applies only the changes it was given', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1'), row('2')]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    const creates = (await changesOf(run.id)).filter(
      (c) => c.changeType === 'create_person',
    );
    await applyImportRun(tenantId, run.id, { only: [creates[0]!.id] });

    const persons = await withTenant(tenantId, (tx) => tx.person.findMany());
    expect(persons).toHaveLength(1);
  });

  it('records an audit event for the run', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, run.id);

    const events = await withTenant(tenantId, (tx) =>
      tx.auditEvent.findMany({ where: { action: 'person_import.run.apply' } }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.targetId).toBe(run.id);
  });

  it('marks a change failed without failing the whole run', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1')]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    const changes = await changesOf(run.id);
    const contract = changes.find((c) => c.changeType === 'create_contract');
    // Apply the contract alone: its person does not exist yet, so it fails.
    const result = await applyImportRun(tenantId, run.id, { only: [contract!.id] });

    expect(result).toEqual({ applied: 0, failed: 1, cancelled: false });
    const after = await changesOf(run.id);
    expect(after.find((c) => c.id === contract!.id)?.status).toBe('failed');
  });

  /**
   * Departure is last. A person whose contract ends in the same run must not
   * be departed before the contract that would have kept them active is
   * written.
   */
  it('orders departure after every other change type', () => {
    expect(PERSON_IMPORT_APPLY_ORDER[PERSON_IMPORT_APPLY_ORDER.length - 1]).toBe('depart_person');
    expect(PERSON_IMPORT_APPLY_ORDER.indexOf('create_person')).toBeLessThan(
      PERSON_IMPORT_APPLY_ORDER.indexOf('create_contract'),
    );
    expect(PERSON_IMPORT_APPLY_ORDER.indexOf('end_contract')).toBeLessThan(
      PERSON_IMPORT_APPLY_ORDER.indexOf('depart_person'),
    );
  });
});

describe('a read that throws a message PostgreSQL will not store', () => {
  /**
   * The same defect 016c32e hoisted `storableMessage` for, on this pipeline.
   *
   * PostgreSQL refuses U+0000 in a text column. The message explaining a
   * failure is written in a `catch`, so if that write throws there is nothing
   * above it to catch again -- and the run is left `running` for ever with an
   * empty `error` column, which from the console is indistinguishable from a
   * run still working.
   *
   * An SFTP server's diagnostics are as much foreign text as a directory's,
   * and this connector holds them at exactly the same point in the same
   * shape.
   */
  const NUL = String.fromCharCode(0);

  it('records the failure even when the message carries a NUL byte', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([], {
        failWith: new Error(`Failure: permission denied, data 0${NUL}, path /export`),
      }),
    );

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.status).toBe('failed');
    expect(run.error).toContain('permission denied');
    expect(run.error).not.toContain(NUL);
  });

  it('leaves no run stranded at running', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([], { failWith: new Error(`bad${NUL}news`) }),
    );

    await previewImportRun(tenantId, provider, sourceId);

    const stranded = await withTenant(tenantId, (tx) =>
      tx.personImportRun.count({ where: { status: 'running' } }),
    );
    expect(stranded).toBe(0);
  });

  /**
   * A mapping failure quotes the file's own cells, so the same byte can
   * arrive through the data rather than through the connector.
   */
  it('stores a mapping failure reason drawn from a cell carrying one', async () => {
    connectorFor.mockReturnValue(
      new FakePersonSource([
        {
          externalId: 'row-1',
          fields: { employeeId: '1', hireDate: `2026${NUL}-13-45` },
          contracts: [],
        },
      ]),
    );

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(1);
    expect(run.mappingFailureReasons.join(' ')).not.toContain(NUL);
  });
});

/**
 * One business email per person. A source row whose address another person
 * already has is rejected on the run, never written.
 */
describe('business email uniqueness', () => {
  const emailRule = { recordType: 'person' as const, sourceColumn: 'email', targetField: 'businessEmail', transform: 'lowercase' as const, isCorrelation: false };

  beforeEach(async () => {
    await withTenant(tenantId, (tx) => setPersonMappings(tx, sourceId, [...rules, emailRule]));
  });

  it('withholds an update to an address another person has', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1', { email: 'ada@example.test' })]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);
    await withTenant(tenantId, (tx) => tx.person.create({
      data: { tenantId, givenName: 'Grace', familyName: 'Hopper', businessEmail: 'grace@example.test' },
    }));

    connectorFor.mockReturnValue(new FakePersonSource([row('1', { email: 'GRACE@example.test' })]));
    const second = await previewImportRun(tenantId, provider, sourceId);

    expect(second.mappingFailures).toBe(1);
    expect(second.mappingFailureReasons).toContain('Employee "1": Grace Hopper already has grace@example.test. Row withheld.');
    expect(second.personsAbsent).toBe(0);
    expect(await changesOf(second.id)).toEqual([]);
  });

  it('withholds a new person whose address an inactive person has', async () => {
    await withTenant(tenantId, (tx) => tx.person.create({
      data: { tenantId, givenName: 'Grace', familyName: 'Hopper', businessEmail: 'grace@example.test', status: 'inactive' },
    }));
    connectorFor.mockReturnValue(new FakePersonSource([row('9', { email: 'grace@example.test' })]));

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(1);
    expect(run.mappingFailureReasons).toContain('Employee "9": Grace Hopper already has grace@example.test. Row withheld.');
    expect(await changesOf(run.id)).toEqual([]);
    expect(await listDuplicateReviews(tenantId)).toEqual([]);
  });

  it('withholds every row of a file that repeats an address', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([
      row('1', { email: 'ada@example.test' }),
      row('2', { email: 'Ada@Example.test' }),
      row('3', { email: 'other@example.test' }),
    ]));

    const run = await previewImportRun(tenantId, provider, sourceId);

    expect(run.mappingFailures).toBe(2);
    expect(run.mappingFailureReasons).toContain('Business email "ada@example.test" appears on more than one row. All its rows were withheld.');
    const created = (await changesOf(run.id)).filter((change) => change.changeType === 'create_person');
    expect(created.map((change) => change.externalId)).toEqual(['3']);
  });

  it('refuses keeping two people on one address in duplicate review', async () => {
    const actor = await withTenant(tenantId, async (tx) => {
      await tx.person.create({
        data: { tenantId, givenName: 'Existing', familyName: 'Person', businessEmail: 'ada@example.test' },
      });
      return (await tx.user.create({ data: { tenantId, login: 'reviewer', email: 'reviewer@example.test', displayName: 'Reviewer' } })).id;
    });
    connectorFor.mockReturnValue(new FakePersonSource([row('new-1', { email: 'ada@example.test' })]));
    await previewImportRun(tenantId, provider, sourceId);
    const reviews = await listDuplicateReviews(tenantId);

    await expect(
      resolveDuplicateReview(tenantId, reviews[0]!.id, actor, 'keep_separate', 'They are two different people'),
    ).rejects.toThrow('Existing Person already has ada@example.test. Link to this person or skip the incoming HR record.');
    expect(await listDuplicateReviews(tenantId)).toHaveLength(1);
  });

  it('fails a create at apply when the address was taken after the preview', async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1', { email: 'ada@example.test' })]));
    const run = await previewImportRun(tenantId, provider, sourceId);
    await withTenant(tenantId, (tx) => tx.person.create({
      data: { tenantId, givenName: 'Grace', familyName: 'Hopper', businessEmail: 'ADA@example.test' },
    }));

    const result = await applyImportRun(tenantId, run.id);

    expect(result.failed).toBeGreaterThan(0);
    const create = (await changesOf(run.id)).find((change) => change.changeType === 'create_person');
    expect(create?.status).toBe('failed');
    expect(create?.message).toBe('Grace Hopper already has ada@example.test.');
  });

  it("carries a changed address onto the person's linked login", async () => {
    connectorFor.mockReturnValue(new FakePersonSource([row('1', { email: 'ada@example.test' })]));
    const first = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, first.id);
    const userId = await withTenant(tenantId, async (tx) => {
      const person = await tx.person.findFirstOrThrow({ where: { externalId: '1' } });
      return (await tx.user.create({
        data: { tenantId, login: 'ada', email: 'ada@example.test', displayName: 'Ada', personId: person.id },
      })).id;
    });

    connectorFor.mockReturnValue(new FakePersonSource([row('1', { email: 'ada.lovelace@example.test' })]));
    const second = await previewImportRun(tenantId, provider, sourceId);
    await applyImportRun(tenantId, second.id);

    const user = await withTenant(tenantId, (tx) => tx.user.findUniqueOrThrow({ where: { id: userId } }));
    expect(user.email).toBe('ada.lovelace@example.test');
  });
});
