import { beforeEach, describe, expect, it } from 'vitest';
import { prisma, withTenant } from '@syntra/db';
import { resetDatabase } from '@syntra/db/src/test-support.js';
import { recordEvent } from '../audit/audit-service.js';
import { LAST_USE_TOUCH_INTERVAL_MS, touchAccountUse } from '../auth/last-use.js';
import { buildSnapshot } from './snapshot-service.js';
import { previewCampaignScope } from './campaign-service.js';
import {
  detectDormancy,
  exclusionOf,
  idleDays,
  lastUseForHolding,
  lastUseOf,
  runDormancyJob,
  type DormancyAccount,
  type DormancyPolicy,
  type LastUseIndex,
} from './dormancy-service.js';
import { updateGovernSettings } from './settings-service.js';

const DAY = 86_400_000;
const NOW = new Date('2026-12-01T09:00:00Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

const policy = (over: Partial<DormancyPolicy> = {}): DormancyPolicy => ({
  dormantAfterDays: 90,
  unusedAssignmentAfterDays: 90,
  newAccountDays: 30,
  excludeServiceAccounts: true,
  excludeBreakGlass: true,
  trackedSince: ago(365),
  ...over,
});

const account = (over: Partial<DormancyAccount> = {}): DormancyAccount => ({
  userId: 'u-1',
  personId: 'p-1',
  name: 'Jane Doe',
  login: 'jane',
  kind: 'person',
  status: 'active',
  createdAt: ago(400),
  lastSignInAt: ago(120),
  breakGlass: false,
  inExcludedGroup: false,
  privileged: false,
  ...over,
});

describe('lastUseOf', () => {
  it('is a use when recorded at or after the baseline', () => {
    expect(lastUseOf(ago(10), ago(20))).toEqual({ status: 'used', at: ago(10) });
  });

  it('is "not since the baseline" when nothing was recorded', () => {
    expect(lastUseOf(null, ago(20))).toEqual({ status: 'not_since', since: ago(20) });
  });

  it('is "not since the baseline" when the record predates tracking', () => {
    // Tracking did not cover the gap between the record and the baseline.
    expect(lastUseOf(ago(300), ago(20))).toEqual({ status: 'not_since', since: ago(20) });
  });

  it('counts whole days', () => {
    expect(idleDays({ status: 'used', at: ago(120) }, NOW)).toBe(120);
  });
});

describe('detectDormancy', () => {
  it('raises a dormant account past the threshold, in words', () => {
    const [draft] = detectDormancy([account()], [], policy(), NOW);
    expect(draft).toMatchObject({
      kind: 'dormant_account',
      severity: 'medium',
      subjectRefType: 'account',
      subjectRefId: 'syntra:u-1',
      detail: { subjectKey: 'person:p-1', idleDays: 120, statement: 'Jane Doe has not signed in for 120 days.' },
    });
  });

  it('raises nothing under the threshold', () => {
    expect(detectDormancy([account({ lastSignInAt: ago(30) })], [], policy(), NOW)).toEqual([]);
  });

  it('never treats an unknown as dormant: tracking that started 10 days ago proves 10 days', () => {
    const drafts = detectDormancy(
      [account({ lastSignInAt: null })],
      [],
      policy({ trackedSince: ago(10) }),
      NOW,
    );
    expect(drafts).toEqual([]);
  });

  it('says "never signed in" for an account created after tracking began', () => {
    const [draft] = detectDormancy(
      [account({ lastSignInAt: null, createdAt: ago(100) })],
      [],
      policy(),
      NOW,
    );
    expect(draft?.detail['statement']).toBe('Jane Doe has never signed in. Account created 100 days ago.');
  });

  it('raises a privileged account as high', () => {
    const [draft] = detectDormancy([account({ privileged: true })], [], policy(), NOW);
    expect(draft?.severity).toBe('high');
  });

  it('leaves out the exclusions', () => {
    expect(exclusionOf(account({ kind: 'service' }), policy(), NOW)).toBe('service_account');
    expect(exclusionOf(account({ breakGlass: true }), policy(), NOW)).toBe('break_glass');
    expect(exclusionOf(account({ inExcludedGroup: true }), policy(), NOW)).toBe('excluded_group');
    expect(exclusionOf(account({ createdAt: ago(5) }), policy(), NOW)).toBe('new_account');
    expect(exclusionOf(account({ status: 'disabled' }), policy(), NOW)).toBe('inactive');
    expect(exclusionOf(account({ kind: 'service' }), policy({ excludeServiceAccounts: false }), NOW)).toBeNull();
  });

  it('raises an unused assignment measured from when it was first seen', () => {
    const drafts = detectDormancy(
      [account({ lastSignInAt: ago(1) })],
      [
        { userId: 'u-1', applicationId: 'a-1', applicationName: 'Salesforce', assignedSeenAt: ago(300), lastLaunchedAt: ago(200) },
        // Given yesterday: not "unused for 200 days".
        { userId: 'u-1', applicationId: 'a-2', applicationName: 'Jira', assignedSeenAt: ago(1), lastLaunchedAt: null },
      ],
      policy(),
      NOW,
    );
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      kind: 'unused_assignment',
      subjectRefId: 'u-1|a-1',
      detail: { statement: 'Jane Doe has not opened Salesforce for 200 days.' },
    });
  });

  it('reports no unused assignments when that half is off', () => {
    const drafts = detectDormancy(
      [account({ lastSignInAt: ago(1) })],
      [{ userId: 'u-1', applicationId: 'a-1', applicationName: 'Salesforce', assignedSeenAt: ago(300), lastLaunchedAt: null }],
      policy({ unusedAssignmentAfterDays: null }),
      NOW,
    );
    expect(drafts).toEqual([]);
  });
});

describe('lastUseForHolding', () => {
  const index: LastUseIndex = {
    trackedSince: ago(365),
    usersByPerson: new Map([['p-1', ['u-1', 'u-2']]]),
    userCreatedAt: new Map([['u-1', ago(400)], ['u-2', ago(400)]]),
    signInByUser: new Map([['u-1', ago(3)]]),
    usageByPair: new Map([
      ['u-1|a-1', { assignedSeenAt: ago(100), lastLaunchedAt: null }],
      ['u-2|a-1', { assignedSeenAt: ago(50), lastLaunchedAt: null }],
      ['u-2|a-2', { assignedSeenAt: ago(50), lastLaunchedAt: ago(7) }],
    ]),
  };

  it('reads an account its sign-in', () => {
    expect(lastUseForHolding({ subjectKey: 'person:p-1', resourceKind: 'syntraUser', resourceId: 'u-1' }, index))
      .toEqual({ lastUseStatus: 'used', lastUsedAt: ago(3) });
  });

  it('reads an application the latest launch of any of the person\'s accounts', () => {
    expect(lastUseForHolding({ subjectKey: 'person:p-1', resourceKind: 'application', resourceId: 'a-2' }, index))
      .toEqual({ lastUseStatus: 'used', lastUsedAt: ago(7) });
  });

  it('claims only the latest baseline when no account launched it', () => {
    expect(lastUseForHolding({ subjectKey: 'person:p-1', resourceKind: 'application', resourceId: 'a-1' }, index))
      .toEqual({ lastUseStatus: 'not_since', lastUsedAt: ago(50) });
  });

  it('is unknown for a target account and not applicable to a group', () => {
    expect(lastUseForHolding({ subjectKey: 'person:p-1', resourceKind: 'targetAccount', resourceId: 'x' }, index).lastUseStatus)
      .toBe('unknown');
    expect(lastUseForHolding({ subjectKey: 'person:p-1', resourceKind: 'syntraGroup', resourceId: 'g' }, index).lastUseStatus)
      .toBeNull();
  });
});

describe('last-use tracking and the dormancy job', () => {
  let tenantId: string;
  let userId: string;
  let personId: string;
  let applicationId: string;

  beforeEach(async () => {
    await resetDatabase();
    const t = await prisma.tenant.create({ data: { name: 'Acme', slug: 'acme' } });
    tenantId = t.id;
    const seeded = await withTenant(tenantId, async (tx) => {
      const person = await tx.person.create({
        data: { tenantId, givenName: 'Jane', familyName: 'Doe', businessEmail: 'jane.doe@acme.test' },
      });
      const user = await tx.user.create({
        data: { tenantId, login: 'jane', email: 'jane.doe@acme.test', displayName: 'Jane D', personId: person.id },
      });
      const app = await tx.application.create({ data: { tenantId, name: 'Salesforce', slug: 'salesforce' } });
      await tx.appAssignment.create({
        data: { tenantId, applicationId: app.id, subjectType: 'user', userId: user.id },
      });
      // One sign-in in the audit log, from before last-use tracking.
      await recordEvent(tx, {
        actorUserId: user.id,
        action: 'auth.login',
        targetType: 'User',
        targetId: user.id,
        outcome: 'success',
        sourceIp: null,
        payload: { login: 'jane' },
      });
      return { userId: user.id, personId: person.id, applicationId: app.id };
    });
    ({ userId, personId, applicationId } = seeded);
  });

  const later = (days: number) => new Date(Date.now() + days * DAY);

  it('writes a sign-in at most once an hour', async () => {
    const first = new Date();
    await withTenant(tenantId, (tx) => touchAccountUse(tx, tenantId, { userId, applicationId, now: first }));
    const soon = new Date(first.getTime() + LAST_USE_TOUCH_INTERVAL_MS / 2);
    await withTenant(tenantId, (tx) => touchAccountUse(tx, tenantId, { userId, applicationId, now: soon }));
    const [signIn, usage] = await withTenant(tenantId, async (tx) => [
      await tx.userLastSignIn.findUniqueOrThrow({ where: { userId } }),
      await tx.applicationUsage.findFirstOrThrow({ where: { userId, applicationId } }),
    ]);
    expect(signIn.lastSignInAt).toEqual(first);
    expect(usage.lastLaunchedAt).toEqual(first);

    const hourLater = new Date(first.getTime() + LAST_USE_TOUCH_INTERVAL_MS + 1);
    await withTenant(tenantId, (tx) => touchAccountUse(tx, tenantId, { userId, applicationId: null, now: hourLater }));
    const moved = await withTenant(tenantId, (tx) => tx.userLastSignIn.findUniqueOrThrow({ where: { userId } }));
    expect(moved.lastSignInAt).toEqual(hourLater);
  });

  it('backfills from the audit log, raises nothing while the policy is off', async () => {
    const result = await runDormancyJob({ tenantId }, { now: later(120) });
    expect(result).toMatchObject({ enabled: false, backfillDone: true, findings: 0 });
    const [signIn, usage, settings] = await withTenant(tenantId, async (tx) => [
      await tx.userLastSignIn.findUnique({ where: { userId } }),
      await tx.applicationUsage.findMany(),
      await tx.governSettings.findUniqueOrThrow({ where: { tenantId } }),
    ]);
    expect(signIn).not.toBeNull();
    expect(usage).toHaveLength(1);
    expect(usage[0]!.lastLaunchedAt).toBeNull();
    expect(settings.lastUseBackfillDoneAt).not.toBeNull();
    expect(await withTenant(tenantId, (tx) => tx.governFinding.count())).toBe(0);
  });

  it('backfills in bounded pages and resumes', async () => {
    await withTenant(tenantId, (tx) =>
      recordEvent(tx, {
        actorUserId: userId, action: 'auth.login', targetType: 'User', targetId: userId,
        outcome: 'success', sourceIp: null, payload: { login: 'jane' },
      }),
    );
    const first = await runDormancyJob({ tenantId }, { now: later(1), backfillPageSize: 1, backfillMaxPages: 1 });
    expect(first.backfillDone).toBe(false);
    const second = await runDormancyJob({ tenantId }, { now: later(1), backfillPageSize: 1, backfillMaxPages: 5 });
    expect(second.backfillDone).toBe(true);
  });

  it('raises both findings when on, and closes them when Jane signs in and opens it', async () => {
    // Observe the assignment first, so the launch clock starts.
    await runDormancyJob({ tenantId });
    await updateGovernSettings(tenantId, null, { dormancyEnabled: true });

    const raised = await runDormancyJob({ tenantId }, { now: later(120) });
    expect(raised.findings).toBe(2);
    const findings = await withTenant(tenantId, (tx) =>
      tx.governFinding.findMany({ where: { status: 'open' }, orderBy: { kind: 'asc' } }),
    );
    expect(findings.map((f) => f.kind)).toEqual(['dormant_account', 'unused_assignment']);
    expect(findings[0]!.detail).toMatchObject({ subjectKey: `person:${personId}`, name: 'Jane Doe' });

    // The campaign scope reads the same findings.
    await buildSnapshot(tenantId, { kind: 'manual' });
    const preview = await previewCampaignScope(tenantId, {
      resourceKinds: ['syntraUser', 'application', 'syntraGroup'],
      dormantOnly: true,
    });
    expect(preview.holdings).toBe(2);

    await withTenant(tenantId, (tx) =>
      touchAccountUse(tx, tenantId, { userId, applicationId, now: later(121) }),
    );
    const closed = await runDormancyJob({ tenantId }, { now: later(121) });
    expect(closed.resolved).toBe(2);
    const after = await withTenant(tenantId, (tx) =>
      tx.governFinding.findMany({ where: { kind: { in: ['dormant_account', 'unused_assignment'] } } }),
    );
    expect(after).toHaveLength(2);
    expect(after.every((f) => f.status === 'resolved' && f.resolvedBySnapshotId === null)).toBe(true);
  });

  it('leaves out a member of an excluded group', async () => {
    await runDormancyJob({ tenantId });
    const groupId = await withTenant(tenantId, async (tx) => {
      const group = await tx.group.create({ data: { tenantId, name: 'Seasonal staff' } });
      await tx.groupMembership.create({ data: { tenantId, groupId: group.id, userId } });
      return group.id;
    });
    await updateGovernSettings(tenantId, null, { dormancyEnabled: true, dormancyExcludedGroupIds: [groupId] });
    const result = await runDormancyJob({ tenantId }, { now: later(120) });
    expect(result.findings).toBe(0);
  });

  it('refuses an excluded group from another tenant', async () => {
    const other = await prisma.tenant.create({ data: { name: 'Other', slug: 'other' } });
    const foreign = await withTenant(other.id, (tx) =>
      tx.group.create({ data: { tenantId: other.id, name: 'Theirs' } }),
    );
    await expect(
      updateGovernSettings(tenantId, null, { dormancyExcludedGroupIds: [foreign.id] }),
    ).rejects.toThrow();
  });
});
