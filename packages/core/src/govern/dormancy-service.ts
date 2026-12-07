import { withTenant, type TenantClient } from '@syntra/db';
import { resolveApplicationPaths } from './collect.js';
import { FINDING_BATCH, upsertFindings, type FindingDraft } from './finding-service.js';
import { governSettings } from './settings-service.js';
import { parseSubjectKey, type FindingKind, type Severity } from './types.js';

/**
 * Dormant accounts and unused application assignments.
 *
 * Reads last-use data (`UserLastSignIn`, `ApplicationUsage`, written by
 * `auth/last-use.ts` on every allowed `authorize()`) and raises findings. It
 * disables nothing and unassigns nothing: removal is an access review's
 * decision, carried out by the revocation batch like any other.
 *
 * UNKNOWN IS NEVER DORMANT. A sign-in is only known to be absent from the
 * time tracking covers (`lastUseTrackedSince`, or the account's creation if
 * later); a launch only from the time the assignment was first seen. An
 * account is dormant when the time known to be without use is at least the
 * policy's days, and not otherwise.
 */

export const DORMANCY_KINDS: readonly FindingKind[] = ['dormant_account', 'unused_assignment'];

/** The audit actions that mean an account signed in, read by the backfill. */
export const SIGN_IN_ACTIONS: readonly string[] = ['auth.login', 'ldap.bind'];

/** Audit events per backfill transaction, as a range of `sequence`. */
export const BACKFILL_PAGE = 5_000;
/** Pages per job run; the backfill resumes at the next run. */
export const BACKFILL_PAGES_PER_RUN = 400;

const MS_PER_DAY = 86_400_000;

export type LastUse =
  | { status: 'used'; at: Date }
  /** No use recorded since `since`, which is as far back as tracking covers. */
  | { status: 'not_since'; since: Date };

/**
 * What is known about one account's (or assignment's) last use.
 *
 * A recorded time before the baseline says nothing about the gap between it
 * and the baseline -- tracking did not cover it -- so it reads as "not since
 * the baseline", the claim that can be stood behind.
 */
export function lastUseOf(recorded: Date | null, baseline: Date): LastUse {
  if (recorded !== null && recorded.getTime() >= baseline.getTime()) {
    return { status: 'used', at: recorded };
  }
  return { status: 'not_since', since: baseline };
}

/** Whole days known to be without use. */
export function idleDays(use: LastUse, now: Date): number {
  const from = use.status === 'used' ? use.at : use.since;
  return Math.max(0, Math.floor((now.getTime() - from.getTime()) / MS_PER_DAY));
}

const later = (a: Date, b: Date): Date => (a.getTime() >= b.getTime() ? a : b);

export interface DormancyPolicy {
  dormantAfterDays: number;
  unusedAssignmentAfterDays: number | null;
  newAccountDays: number;
  excludeServiceAccounts: boolean;
  excludeBreakGlass: boolean;
  trackedSince: Date;
}

export interface DormancyAccount {
  userId: string;
  personId: string | null;
  /** The person's name, else the account's display name. */
  name: string;
  login: string;
  kind: string;
  status: string;
  createdAt: Date;
  lastSignInAt: Date | null;
  breakGlass: boolean;
  inExcludedGroup: boolean;
  /** Holds any Syntra role. */
  privileged: boolean;
}

export interface DormancyAssignment {
  userId: string;
  applicationId: string;
  applicationName: string;
  assignedSeenAt: Date;
  lastLaunchedAt: Date | null;
}

/** Why an account is left out, or null when it is considered. */
export function exclusionOf(
  account: DormancyAccount,
  policy: DormancyPolicy,
  now: Date,
): 'inactive' | 'service_account' | 'break_glass' | 'excluded_group' | 'new_account' | null {
  // A disabled account is not dormant: it cannot sign in, which is the state
  // a dormancy finding asks for.
  if (account.status !== 'active') return 'inactive';
  if (policy.excludeServiceAccounts && account.kind === 'service') return 'service_account';
  if (policy.excludeBreakGlass && account.breakGlass) return 'break_glass';
  if (account.inExcludedGroup) return 'excluded_group';
  if (now.getTime() - account.createdAt.getTime() < policy.newAccountDays * MS_PER_DAY) {
    return 'new_account';
  }
  return null;
}

const subjectKeyOf = (account: DormancyAccount): string =>
  account.personId === null ? `account:syntra:${account.userId}` : `person:${account.personId}`;

const signInStatement = (account: DormancyAccount, use: LastUse, days: number): string => {
  if (use.status === 'used') return `${account.name} has not signed in for ${days} days.`;
  if (account.lastSignInAt === null && use.since.getTime() === account.createdAt.getTime()) {
    return `${account.name} has never signed in. Account created ${days} days ago.`;
  }
  return `${account.name} has not signed in for at least ${days} days.`;
};

const launchStatement = (
  account: DormancyAccount,
  assignment: DormancyAssignment,
  use: LastUse,
  days: number,
): string =>
  use.status === 'used'
    ? `${account.name} has not opened ${assignment.applicationName} for ${days} days.`
    : `${account.name} has not opened ${assignment.applicationName} for at least ${days} days.`;

/**
 * The two finding kinds, from last-use data. PURE: the job loads, this
 * decides, `reconcileDormancyFindings` writes.
 */
export function detectDormancy(
  accounts: readonly DormancyAccount[],
  assignments: readonly DormancyAssignment[],
  policy: DormancyPolicy,
  now: Date,
): FindingDraft[] {
  const drafts: FindingDraft[] = [];
  const considered = new Map<string, DormancyAccount>();

  for (const account of accounts) {
    if (exclusionOf(account, policy, now) !== null) continue;
    considered.set(account.userId, account);

    const use = lastUseOf(account.lastSignInAt, later(policy.trackedSince, account.createdAt));
    const days = idleDays(use, now);
    if (days < policy.dormantAfterDays) continue;
    drafts.push({
      kind: 'dormant_account',
      severity: (account.privileged ? 'high' : 'medium') as Severity,
      subjectRefType: 'account',
      subjectRefId: `syntra:${account.userId}`,
      detail: {
        subjectKey: subjectKeyOf(account),
        userId: account.userId,
        personId: account.personId,
        name: account.name,
        login: account.login,
        lastUseStatus: use.status,
        lastUsedAt: use.status === 'used' ? use.at.toISOString() : use.since.toISOString(),
        idleDays: days,
        thresholdDays: policy.dormantAfterDays,
        privileged: account.privileged,
        statement: signInStatement(account, use, days),
      },
    });
  }

  if (policy.unusedAssignmentAfterDays === null) return drafts;
  const threshold = policy.unusedAssignmentAfterDays;

  for (const assignment of assignments) {
    const account = considered.get(assignment.userId);
    if (account === undefined) continue;
    const use = lastUseOf(assignment.lastLaunchedAt, assignment.assignedSeenAt);
    const days = idleDays(use, now);
    if (days < threshold) continue;
    drafts.push({
      kind: 'unused_assignment',
      severity: 'low',
      subjectRefType: 'assignment',
      subjectRefId: `${assignment.userId}|${assignment.applicationId}`,
      detail: {
        subjectKey: subjectKeyOf(account),
        userId: account.userId,
        personId: account.personId,
        name: account.name,
        login: account.login,
        applicationId: assignment.applicationId,
        applicationName: assignment.applicationName,
        resourceName: assignment.applicationName,
        lastUseStatus: use.status,
        lastUsedAt: use.status === 'used' ? use.at.toISOString() : use.since.toISOString(),
        idleDays: days,
        thresholdDays: threshold,
        statement: launchStatement(account, assignment, use, days),
      },
    });
  }

  return drafts;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Upsert, then close every open dormancy finding this run did not raise.
 *
 * A closed dormancy finding names no snapshot: no snapshot showed it gone, a
 * sign-in or a launch did. The CHECK constraint exempts these two kinds by
 * name. `accepted` is left alone, as `reconcileFindings` leaves it.
 */
export async function reconcileDormancyFindings(
  tenantId: string,
  drafts: readonly FindingDraft[],
  now: Date,
): Promise<{ opened: number; updated: number; resolved: number }> {
  const { opened, updated } = await upsertFindings(tenantId, drafts, { now });
  const seen = new Set(drafts.map((d) => `${d.kind}|${d.subjectRefType}|${d.subjectRefId}`));
  const open = await withTenant(tenantId, (tx) =>
    tx.governFinding.findMany({
      where: { kind: { in: [...DORMANCY_KINDS] }, status: { in: ['open', 'acknowledged'] } },
      select: { id: true, kind: true, subjectRefType: true, subjectRefId: true },
    }),
  );
  const gone = open
    .filter((f) => !seen.has(`${f.kind}|${f.subjectRefType}|${f.subjectRefId}`))
    .map((f) => f.id);

  let resolved = 0;
  for (const batch of chunk(gone, FINDING_BATCH)) {
    resolved += await withTenant(tenantId, async (tx) => {
      const result = await tx.governFinding.updateMany({
        where: { id: { in: batch }, kind: { in: [...DORMANCY_KINDS] } },
        data: { status: 'resolved', resolvedAt: now },
      });
      return result.count;
    });
  }
  return { opened, updated, resolved };
}

/**
 * Raises sign-in times from the audit log, a bounded range of `sequence` per
 * transaction, resuming where the last run stopped.
 *
 * Reads only: no lock is taken on `AuditEvent`. When it reaches the head it
 * also reads API tokens' last use, then moves `lastUseTrackedSince` back to
 * the oldest audit event -- from then on every sign-in in the retained log is
 * known, so dormancy can be measured from there rather than from the upgrade.
 */
export async function backfillSignIns(
  tenantId: string,
  options: { now?: Date; pageSize?: number; maxPages?: number } = {},
): Promise<{ pages: number; done: boolean }> {
  const now = options.now ?? new Date();
  const pageSize = options.pageSize ?? BACKFILL_PAGE;
  const maxPages = options.maxPages ?? BACKFILL_PAGES_PER_RUN;

  const start = await withTenant(tenantId, async (tx) => {
    const settings = await governSettings(tx);
    const head = await tx.auditEvent.aggregate({ _max: { sequence: true } });
    return { settings, head: head._max.sequence ?? 0 };
  });
  if (start.settings.lastUseBackfillDoneAt !== null) return { pages: 0, done: true };

  let cursor = start.settings.lastUseBackfillSequence;
  let pages = 0;
  while (cursor < start.head && pages < maxPages) {
    const from = cursor;
    const to = Math.min(cursor + pageSize, start.head);
    await withTenant(tenantId, async (tx) => {
      const rows = await tx.auditEvent.groupBy({
        by: ['actorUserId'],
        where: {
          sequence: { gt: from, lte: to },
          action: { in: [...SIGN_IN_ACTIONS] },
          outcome: 'success',
          actorUserId: { not: null },
        },
        _max: { occurredAt: true },
      });
      await raiseSignIns(
        tx,
        tenantId,
        rows
          .filter((r) => r.actorUserId !== null && r._max.occurredAt !== null)
          .map((r) => ({ userId: r.actorUserId!, at: r._max.occurredAt! })),
      );
      await tx.governSettings.update({
        where: { tenantId },
        data: { lastUseBackfillSequence: to },
      });
    });
    cursor = to;
    pages += 1;
  }

  if (cursor < start.head) return { pages, done: false };

  await withTenant(tenantId, async (tx) => {
    const tokens = await tx.apiToken.groupBy({
      by: ['userId'],
      where: { lastUsedAt: { not: null } },
      _max: { lastUsedAt: true },
    });
    await raiseSignIns(
      tx,
      tenantId,
      tokens
        .filter((t) => t._max.lastUsedAt !== null)
        .map((t) => ({ userId: t.userId, at: t._max.lastUsedAt! })),
    );
    const oldest = await tx.auditEvent.aggregate({ _min: { occurredAt: true } });
    const settings = await governSettings(tx);
    const earliest = oldest._min.occurredAt;
    await tx.governSettings.update({
      where: { tenantId },
      data: {
        lastUseBackfillDoneAt: now,
        ...(earliest !== null && earliest.getTime() < settings.lastUseTrackedSince.getTime()
          ? { lastUseTrackedSince: earliest }
          : {}),
      },
    });
  });
  return { pages, done: true };
}

/** Moves each account's sign-in time forward to `at`, never back. */
async function raiseSignIns(
  tx: TenantClient,
  tenantId: string,
  rows: readonly { userId: string; at: Date }[],
): Promise<void> {
  if (rows.length === 0) return;
  // An event may name an account since deleted; its row would fail the
  // foreign key and take the page with it.
  const existing = new Set(
    (
      await tx.user.findMany({
        where: { id: { in: rows.map((r) => r.userId) } },
        select: { id: true },
      })
    ).map((u) => u.id),
  );
  for (const row of rows) {
    if (!existing.has(row.userId)) continue;
    const moved = await tx.userLastSignIn.updateMany({
      where: { userId: row.userId, lastSignInAt: { lt: row.at } },
      data: { lastSignInAt: row.at },
    });
    if (moved.count === 0) {
      await tx.userLastSignIn.createMany({
        data: [{ tenantId, userId: row.userId, lastSignInAt: row.at }],
        skipDuplicates: true,
      });
    }
  }
}

/**
 * Records when each current application assignment was first seen, and
 * deletes the usage rows of assignments that have ended.
 *
 * `assignedSeenAt` is the baseline an unused assignment is measured from: a
 * person given an application yesterday has not "not opened it for 200 days".
 */
export async function observeAssignments(
  tenantId: string,
  now: Date,
): Promise<{ added: number; removed: number }> {
  const { held, rows } = await withTenant(tenantId, async (tx) => ({
    held: await resolveApplicationPaths(tx),
    rows: await tx.applicationUsage.findMany({
      select: { id: true, userId: true, applicationId: true },
    }),
  }));
  const heldKeys = new Set(held.map((p) => `${p.userId}|${p.applicationId}`));
  const known = new Set(rows.map((r) => `${r.userId}|${r.applicationId}`));

  const toAdd = [...heldKeys].filter((key) => !known.has(key));
  const toRemove = rows.filter((r) => !heldKeys.has(`${r.userId}|${r.applicationId}`)).map((r) => r.id);

  for (const batch of chunk(toAdd, 500)) {
    await withTenant(tenantId, (tx) =>
      tx.applicationUsage.createMany({
        data: batch.map((key) => {
          const [userId, applicationId] = key.split('|') as [string, string];
          return { tenantId, userId, applicationId, assignedSeenAt: now, lastLaunchedAt: null };
        }),
        skipDuplicates: true,
      }),
    );
  }
  for (const batch of chunk(toRemove, 500)) {
    await withTenant(tenantId, (tx) => tx.applicationUsage.deleteMany({ where: { id: { in: batch } } }));
  }
  return { added: toAdd.length, removed: toRemove.length };
}

const personName = (p: { givenName: string; familyName: string }): string =>
  [p.givenName, p.familyName].map((s) => s.trim()).filter((s) => s !== '').join(' ');

async function loadDormancyInput(tx: TenantClient, excludedGroupIds: readonly string[]) {
  const [users, signIns, breakGlass, excluded, roles, usages, applications] = await Promise.all([
    tx.user.findMany({
      select: {
        id: true, personId: true, displayName: true, login: true,
        kind: true, status: true, createdAt: true,
      },
    }),
    tx.userLastSignIn.findMany({ select: { userId: true, lastSignInAt: true } }),
    tx.breakGlassAccount.findMany({ select: { userId: true } }),
    excludedGroupIds.length === 0
      ? []
      : tx.groupMembership.findMany({
          where: { groupId: { in: [...excludedGroupIds] } },
          select: { userId: true },
        }),
    tx.roleAssignment.findMany({ select: { userId: true } }),
    tx.applicationUsage.findMany({
      select: { userId: true, applicationId: true, assignedSeenAt: true, lastLaunchedAt: true },
    }),
    tx.application.findMany({ select: { id: true, name: true } }),
  ]);
  const personIds = [...new Set(users.map((u) => u.personId).filter((x): x is string => x !== null))];
  const persons = personIds.length === 0
    ? []
    : await tx.person.findMany({
        where: { id: { in: personIds } },
        select: { id: true, givenName: true, familyName: true },
      });

  const nameByPerson = new Map(persons.map((p) => [p.id, personName(p)]));
  const signInByUser = new Map(signIns.map((s) => [s.userId, s.lastSignInAt]));
  const breakGlassIds = new Set(breakGlass.map((b) => b.userId));
  const excludedIds = new Set(excluded.map((m) => m.userId));
  const privilegedIds = new Set(roles.map((r) => r.userId));
  const appName = new Map(applications.map((a) => [a.id, a.name]));

  const accounts: DormancyAccount[] = users.map((u) => ({
    userId: u.id,
    personId: u.personId,
    name: (u.personId === null ? null : nameByPerson.get(u.personId)) || u.displayName,
    login: u.login,
    kind: u.kind,
    status: u.status,
    createdAt: u.createdAt,
    lastSignInAt: signInByUser.get(u.id) ?? null,
    breakGlass: breakGlassIds.has(u.id),
    inExcludedGroup: excludedIds.has(u.id),
    privileged: privilegedIds.has(u.id),
  }));
  const assignments: DormancyAssignment[] = usages.map((r) => ({
    userId: r.userId,
    applicationId: r.applicationId,
    applicationName: appName.get(r.applicationId) ?? r.applicationId,
    assignedSeenAt: r.assignedSeenAt,
    lastLaunchedAt: r.lastLaunchedAt,
  }));
  return { accounts, assignments };
}

export interface DormancyRunResult {
  enabled: boolean;
  backfillDone: boolean;
  findings: number;
  opened: number;
  resolved: number;
}

/**
 * The scheduled dormancy job: backfill (bounded), observe assignments, then
 * detect and reconcile.
 *
 * Tracking runs whether or not the policy is on, so turning it on does not
 * start the clock from zero. With the policy off, nothing is raised and the
 * open dormancy findings are closed.
 */
export async function runDormancyJob(
  payload: { tenantId: string },
  options: { now?: Date; backfillPageSize?: number; backfillMaxPages?: number } = {},
): Promise<DormancyRunResult> {
  const now = options.now ?? new Date();
  const { tenantId } = payload;

  const backfill = await backfillSignIns(tenantId, {
    now,
    ...(options.backfillPageSize === undefined ? {} : { pageSize: options.backfillPageSize }),
    ...(options.backfillMaxPages === undefined ? {} : { maxPages: options.backfillMaxPages }),
  });
  await observeAssignments(tenantId, now);

  const settings = await withTenant(tenantId, (tx) => governSettings(tx));
  if (!settings.dormancyEnabled) {
    const closed = await reconcileDormancyFindings(tenantId, [], now);
    return { enabled: false, backfillDone: backfill.done, findings: 0, opened: 0, resolved: closed.resolved };
  }

  const input = await withTenant(tenantId, (tx) =>
    loadDormancyInput(tx, settings.dormancyExcludedGroupIds),
  );
  const drafts = detectDormancy(
    input.accounts,
    input.assignments,
    {
      dormantAfterDays: settings.dormantAfterDays,
      unusedAssignmentAfterDays: settings.unusedAssignmentAfterDays,
      newAccountDays: settings.dormancyNewAccountDays,
      excludeServiceAccounts: settings.dormancyExcludeServiceAccounts,
      excludeBreakGlass: settings.dormancyExcludeBreakGlass,
      trackedSince: settings.lastUseTrackedSince,
    },
    now,
  );
  const result = await reconcileDormancyFindings(tenantId, drafts, now);
  return {
    enabled: true,
    backfillDone: backfill.done,
    findings: drafts.length,
    opened: result.opened,
    resolved: result.resolved,
  };
}

// ---- access reviews ---------------------------------------------------------

/**
 * Which holdings an open dormancy finding is about, for a campaign: the
 * dormant accounts, and the (account, application) pairs not opened.
 */
export interface DormancyMarks {
  dormantUserIds: ReadonlySet<string>;
  unusedPairs: ReadonlySet<string>;
}

export async function loadDormancyMarks(tx: TenantClient): Promise<DormancyMarks> {
  const findings = await tx.governFinding.findMany({
    where: { kind: { in: [...DORMANCY_KINDS] }, status: { in: ['open', 'acknowledged'] } },
    select: { kind: true, subjectRefId: true },
  });
  const dormantUserIds = new Set<string>();
  const unusedPairs = new Set<string>();
  for (const f of findings) {
    if (f.kind === 'dormant_account' && f.subjectRefId.startsWith('syntra:')) {
      dormantUserIds.add(f.subjectRefId.slice('syntra:'.length));
    } else if (f.kind === 'unused_assignment') {
      unusedPairs.add(f.subjectRefId);
    }
  }
  return { dormantUserIds, unusedPairs };
}

/** The Syntra accounts behind a holding's subject. */
export function usersOfSubject(
  subjectKey: string,
  usersByPerson: ReadonlyMap<string, readonly string[]>,
): string[] {
  const subject = parseSubjectKey(subjectKey);
  if (subject === null) return [];
  if (subject.kind === 'person') return [...(usersByPerson.get(subject.personId) ?? [])];
  return subject.systemId === 'syntra' ? [subject.accountRef] : [];
}

/**
 * Whether an open dormancy finding is about this holding: a Syntra account
 * that is dormant, or an application none of the subject's accounts has
 * opened.
 */
export function holdingIsDormant(
  holding: { subjectKey: string; resourceKind: string; resourceId: string },
  marks: DormancyMarks,
  usersByPerson: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (holding.resourceKind === 'syntraUser') return marks.dormantUserIds.has(holding.resourceId);
  if (holding.resourceKind !== 'application') return false;
  const users = usersOfSubject(holding.subjectKey, usersByPerson);
  return users.some((userId) => marks.unusedPairs.has(`${userId}|${holding.resourceId}`));
}

export interface ItemLastUse {
  lastUseStatus: 'used' | 'not_since' | 'unknown' | null;
  lastUsedAt: Date | null;
}

/** Everything `lastUseForHolding` reads, loaded once per campaign. */
export interface LastUseIndex {
  trackedSince: Date;
  usersByPerson: ReadonlyMap<string, readonly string[]>;
  userCreatedAt: ReadonlyMap<string, Date>;
  signInByUser: ReadonlyMap<string, Date>;
  usageByPair: ReadonlyMap<string, { assignedSeenAt: Date; lastLaunchedAt: Date | null }>;
}

export async function loadLastUseIndex(tx: TenantClient): Promise<LastUseIndex> {
  const [settings, users, signIns, usages] = await Promise.all([
    governSettings(tx),
    tx.user.findMany({ select: { id: true, personId: true, createdAt: true } }),
    tx.userLastSignIn.findMany({ select: { userId: true, lastSignInAt: true } }),
    tx.applicationUsage.findMany({
      select: { userId: true, applicationId: true, assignedSeenAt: true, lastLaunchedAt: true },
    }),
  ]);
  const usersByPerson = new Map<string, string[]>();
  for (const u of users) {
    if (u.personId === null) continue;
    usersByPerson.set(u.personId, [...(usersByPerson.get(u.personId) ?? []), u.id]);
  }
  return {
    trackedSince: settings.lastUseTrackedSince,
    usersByPerson,
    userCreatedAt: new Map(users.map((u) => [u.id, u.createdAt])),
    signInByUser: new Map(signIns.map((s) => [s.userId, s.lastSignInAt])),
    usageByPair: new Map(
      usages.map((r) => [
        `${r.userId}|${r.applicationId}`,
        { assignedSeenAt: r.assignedSeenAt, lastLaunchedAt: r.lastLaunchedAt },
      ]),
    ),
  };
}

const toItem = (use: LastUse): ItemLastUse =>
  use.status === 'used'
    ? { lastUseStatus: 'used', lastUsedAt: use.at }
    : { lastUseStatus: 'not_since', lastUsedAt: use.since };

/**
 * Last use for a campaign item, copied onto the item at generation.
 *
 * A Syntra account: its last sign-in. An application: the latest launch by
 * any of the subject's accounts, or "not since" the latest baseline among
 * them when none launched. A target account: unknown, because no connector
 * reads the target's own last sign-in yet. Anything else: not applicable.
 */
export function lastUseForHolding(
  holding: { subjectKey: string; resourceKind: string; resourceId: string },
  index: LastUseIndex,
): ItemLastUse {
  if (holding.resourceKind === 'targetAccount') return { lastUseStatus: 'unknown', lastUsedAt: null };

  if (holding.resourceKind === 'syntraUser') {
    const createdAt = index.userCreatedAt.get(holding.resourceId);
    if (createdAt === undefined) return { lastUseStatus: 'unknown', lastUsedAt: null };
    return toItem(
      lastUseOf(index.signInByUser.get(holding.resourceId) ?? null, later(index.trackedSince, createdAt)),
    );
  }

  if (holding.resourceKind === 'application') {
    const uses = usersOfSubject(holding.subjectKey, index.usersByPerson)
      .map((userId) => index.usageByPair.get(`${userId}|${holding.resourceId}`))
      .filter((u): u is { assignedSeenAt: Date; lastLaunchedAt: Date | null } => u !== undefined)
      .map((u) => lastUseOf(u.lastLaunchedAt, u.assignedSeenAt));
    if (uses.length === 0) return { lastUseStatus: 'unknown', lastUsedAt: null };
    const used = uses.filter((u): u is Extract<LastUse, { status: 'used' }> => u.status === 'used');
    if (used.length > 0) {
      return toItem(used.reduce((a, b) => (a.at.getTime() >= b.at.getTime() ? a : b)));
    }
    // Each account is known unused since its own baseline; for the subject,
    // only the latest of those holds for all of them.
    const since = uses
      .map((u) => (u.status === 'not_since' ? u.since : u.at))
      .reduce((a, b) => later(a, b));
    return { lastUseStatus: 'not_since', lastUsedAt: since };
  }

  return { lastUseStatus: null, lastUsedAt: null };
}
