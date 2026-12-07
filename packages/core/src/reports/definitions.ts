import { Prisma, withTenant, type TenantClient } from '@syntra/db';
import { REPORT_PARAMS, type ReportId } from '@syntra/contracts';
import { auditSearchSql, type AuditEventRow } from '../audit/audit-search.js';
import { summariseAttributions, type AttributionDraft } from '../govern/attribute.js';
import { detectAccessWithoutContract, type DetectHolding } from '../govern/finding-service.js';
import { readableSnapshot, type ReadableSnapshot } from '../govern/readable.js';
import { bodyOf, headerOf, scopeSystemAccessRows, whoHasAccessToSystem } from '../govern/report-service.js';
import { personIdsInScope, type GovernScope } from '../govern/scope.js';
import { SYNTRA_SYSTEM_ID } from '../govern/types.js';

/**
 * The built-in reports: each one query with a closed set of parameters,
 * returning rows with typed columns.
 *
 * Every report is a VIEW over a question the product already answers, not a
 * second answer to it. "Who has access" is `whoHasAccessToSystem` and its
 * scope filter; "leavers" is `detectAccessWithoutContract`, the leaver rule
 * Govern raises findings with; the sign-in report is `auditSearchSql`. A
 * report that computed any of these its own way would one day disagree with
 * the screen it summarises.
 *
 * The reader's scope is applied here, to the rows, by the same rules the
 * console's own read paths use: a report never shows a row its reader could
 * not see in the console.
 */

export type ReportFamily = 'govern' | 'audit';
export type ReportColumnType = 'text' | 'number' | 'datetime' | 'boolean';

export interface ReportColumn {
  key: string;
  type: ReportColumnType;
}

export type ReportCell = string | number | boolean | null;
export type ReportRow = Record<string, ReportCell>;

/** Rows one run returns, interactively or into a stored result. */
export const REPORT_ROW_LIMIT = 5_000;

export interface ReportOutput {
  rows: ReportRow[];
  /** More rows matched than `limit`; `rows` holds the first `limit`. */
  truncated: boolean;
  /** The as-of time of the data: a snapshot's, or the moment a live report ran. */
  asOf: Date;
  snapshotId: string | null;
  /** Rows left out because the reader's scope does not admit them. */
  withheldForScope: number;
}

export interface ReportContext {
  tenantId: string;
  params: Record<string, unknown>;
  /** The reader's Govern scope. `tenant` for an audit report. */
  scope: GovernScope;
  limit: number;
  now: Date;
}

export interface ReportDefinition {
  id: ReportId;
  family: ReportFamily;
  /** `snapshot`: read from the latest complete access snapshot. `live`: from current records. */
  source: 'snapshot' | 'live';
  columns: ReportColumn[];
  run(ctx: ReportContext): Promise<ReportOutput>;
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

function cap(rows: ReportRow[], limit: number): { rows: ReportRow[]; truncated: boolean } {
  return rows.length > limit ? { rows: rows.slice(0, limit), truncated: true } : { rows, truncated: false };
}

async function admittedFor(tx: TenantClient, scope: GovernScope): Promise<ReadonlySet<string> | 'all'> {
  return scope.kind === 'tenant' ? 'all' : personIdsInScope(tx, scope);
}

/** Names for the systems a snapshot read, with Syntra itself named too. */
function systemNames(snapshot: ReadableSnapshot): Map<string, string> {
  const names = new Map(snapshot.sources.map((s) => [s.sourceId, s.sourceName]));
  names.set(SYNTRA_SYSTEM_ID, 'Syntra');
  return names;
}

async function personNames(tx: TenantClient, ids: readonly string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const persons = await tx.person.findMany({
    where: { id: { in: unique } },
    select: { id: true, givenName: true, familyName: true },
  });
  return new Map(persons.map((p) => [p.id, `${p.givenName} ${p.familyName}`.trim()]));
}

// ---- (a) who has access to an application or entitlement ----------------------

const accessHolders: ReportDefinition = {
  id: 'access_holders',
  family: 'govern',
  source: 'snapshot',
  columns: [
    { key: 'person', type: 'text' },
    { key: 'bucket', type: 'text' },
    { key: 'system', type: 'text' },
    { key: 'resource_kind', type: 'text' },
    { key: 'resource', type: 'text' },
    { key: 'state', type: 'text' },
    { key: 'granted_through', type: 'text' },
    { key: 'observed_at', type: 'datetime' },
    { key: 'last_certified_at', type: 'datetime' },
    { key: 'last_certified_by', type: 'text' },
  ],
  async run(ctx) {
    const params = REPORT_PARAMS.access_holders.parse(ctx.params);
    const report = await whoHasAccessToSystem(ctx.tenantId, params);
    const header = headerOf(report);
    const admitted = await withTenant(ctx.tenantId, (tx) => admittedFor(tx, ctx.scope));
    const scoped = scopeSystemAccessRows(bodyOf(report).rows, admitted);
    const names = new Map<string, string>();
    let asOf = ctx.now;
    let snapshotId: string | null = null;
    if (!header.live) {
      for (const source of header.sources) names.set(source.sourceId, source.sourceName);
      asOf = new Date(header.asOf);
      snapshotId = header.snapshotId;
    }
    names.set(SYNTRA_SYSTEM_ID, 'Syntra');
    const rows: ReportRow[] = scoped.rows.flatMap((row) =>
      row.resources.map((resource) => ({
        person: row.displayName,
        bucket: row.bucket,
        system: names.get(params.systemId) ?? params.systemId,
        resource_kind: resource.resourceKind,
        resource: resource.resourceName,
        state: resource.state,
        granted_through: resource.provenance,
        observed_at: resource.observedAt,
        last_certified_at: resource.lastCertifiedAt,
        last_certified_by: resource.lastCertifiedBy,
      })),
    );
    return { ...cap(rows, ctx.limit), asOf, snapshotId, withheldForScope: scoped.withheldForScope };
  },
};

// ---- (b) leavers who still have an enabled account ----------------------------

const leaversWithAccounts: ReportDefinition = {
  id: 'leavers_with_accounts',
  family: 'govern',
  source: 'live',
  columns: [
    { key: 'person', type: 'text' },
    { key: 'contract_ended_at', type: 'datetime' },
    { key: 'system', type: 'text' },
    { key: 'account_kind', type: 'text' },
    { key: 'account', type: 'text' },
  ],
  async run(ctx) {
    REPORT_PARAMS.leavers_with_accounts.parse(ctx.params);
    const loaded = await withTenant(ctx.tenantId, async (tx) => ({
      contracts: await tx.contract.findMany({ select: { personId: true, startDate: true, endDate: true } }),
      users: await tx.user.findMany({
        where: { status: 'active', personId: { not: null } },
        select: { id: true, login: true, personId: true },
      }),
      accounts: await tx.targetAccount.findMany({
        where: { status: 'active' },
        select: { id: true, personId: true, correlationKey: true, targetSystemId: true },
      }),
      targets: await tx.targetSystem.findMany({ select: { id: true, name: true } }),
      admitted: await admittedFor(tx, ctx.scope),
    }));
    const targetName = new Map(loaded.targets.map((t) => [t.id, t.name]));

    // ENABLED accounts only: an active Syntra login, or a target account
    // Provision records as active. The leaver rule itself is Govern's.
    const holdings: DetectHolding[] = [
      ...loaded.users.map((u) => ({
        subjectKey: `person:${u.personId!}`,
        personId: u.personId!,
        accountRef: null,
        systemId: SYNTRA_SYSTEM_ID,
        systemName: 'Syntra',
        resourceKind: 'syntraUser',
        resourceId: u.id,
        resourceName: u.login,
        privileged: false,
        unattributable: false,
        attributionKinds: [],
      })),
      ...loaded.accounts.map((a) => ({
        subjectKey: `person:${a.personId}`,
        personId: a.personId,
        accountRef: null,
        systemId: a.targetSystemId,
        systemName: targetName.get(a.targetSystemId) ?? a.targetSystemId,
        resourceKind: 'targetAccount',
        resourceId: a.id,
        resourceName: a.correlationKey,
        privileged: false,
        unattributable: false,
        attributionKinds: [],
      })),
    ];
    const findings = detectAccessWithoutContract(holdings, loaded.contracts, ctx.now);
    const visible = findings.filter((f) => loaded.admitted === 'all' || loaded.admitted.has(f.subjectRefId));

    const lastEnd = new Map<string, Date>();
    for (const contract of loaded.contracts) {
      if (contract.endDate === null) continue;
      const previous = lastEnd.get(contract.personId);
      if (previous === undefined || contract.endDate > previous) lastEnd.set(contract.personId, contract.endDate);
    }
    const names = await withTenant(ctx.tenantId, (tx) => personNames(tx, visible.map((f) => f.subjectRefId)));

    const rows: ReportRow[] = visible
      .flatMap((finding) => {
        const personId = finding.subjectRefId;
        const held = (finding.detail['holdings'] ?? []) as {
          systemName: string;
          resourceKind: string;
          resourceName: string;
        }[];
        return held.map((h) => ({
          person: names.get(personId) ?? personId,
          contract_ended_at: iso(lastEnd.get(personId)),
          system: h.systemName,
          account_kind: h.resourceKind,
          account: h.resourceName,
        }));
      })
      .sort((a, b) => String(a.person).localeCompare(String(b.person)) || String(a.system).localeCompare(String(b.system)));
    return {
      ...cap(rows, ctx.limit),
      asOf: ctx.now,
      snapshotId: null,
      withheldForScope: findings.length - visible.length,
    };
  },
};

// ---- (c) accounts with no person behind them ------------------------------------

const orphanAccounts: ReportDefinition = {
  id: 'orphan_accounts',
  family: 'govern',
  source: 'snapshot',
  columns: [
    { key: 'system', type: 'text' },
    { key: 'account', type: 'text' },
    { key: 'state', type: 'text' },
    { key: 'observed_at', type: 'datetime' },
    { key: 'proposed_owners', type: 'number' },
  ],
  // NOT SCOPED, for the reason `GOVERN_READ_ROUTES` records for the orphan
  // list: an orphan account belongs to nobody, so it is in no org unit, and a
  // scoped reader must still see that they exist.
  async run(ctx) {
    const params = REPORT_PARAMS.orphan_accounts.parse(ctx.params);
    return withTenant(ctx.tenantId, async (tx) => {
      const snapshot = await readableSnapshot(tx);
      const holdings = await tx.holding.findMany({
        where: {
          snapshotId: snapshot.id,
          personId: null,
          resourceKind: 'targetAccount',
          ...(params.systemId === undefined ? {} : { systemId: params.systemId }),
        },
        select: { systemId: true, accountRef: true, resourceName: true, state: true, observedAt: true },
        orderBy: [{ systemId: 'asc' }, { resourceName: 'asc' }],
        take: ctx.limit + 1,
      });
      const refs = [...new Set(holdings.map((h) => h.accountRef).filter((r): r is string => r !== null))];
      const proposals =
        refs.length === 0
          ? []
          : await tx.accountAttribution.findMany({
              where: { status: 'proposed', accountRef: { in: refs } },
              select: { systemId: true, accountRef: true },
            });
      const proposed = new Map<string, number>();
      for (const p of proposals) {
        const key = `${p.systemId}|${p.accountRef}`;
        proposed.set(key, (proposed.get(key) ?? 0) + 1);
      }
      const names = systemNames(snapshot);
      const rows: ReportRow[] = holdings.map((h) => ({
        system: names.get(h.systemId) ?? h.systemId,
        account: h.accountRef ?? h.resourceName,
        state: h.state,
        observed_at: h.observedAt.toISOString(),
        proposed_owners: proposed.get(`${h.systemId}|${h.accountRef ?? ''}`) ?? 0,
      }));
      return { ...cap(rows, ctx.limit), asOf: snapshot.asOf, snapshotId: snapshot.id, withheldForScope: 0 };
    });
  },
};

// ---- (d) access review completion by reviewer -------------------------------------

const reviewCompletion: ReportDefinition = {
  id: 'review_completion',
  family: 'govern',
  source: 'live',
  columns: [
    { key: 'campaign', type: 'text' },
    { key: 'due_at', type: 'datetime' },
    { key: 'reviewer', type: 'text' },
    { key: 'assigned', type: 'number' },
    { key: 'pending', type: 'number' },
    { key: 'decided_by_reviewer', type: 'number' },
    { key: 'percent_complete', type: 'number' },
    { key: 'last_decision_at', type: 'datetime' },
  ],
  async run(ctx) {
    const params = REPORT_PARAMS.review_completion.parse(ctx.params);
    return withTenant(ctx.tenantId, async (tx) => {
      const campaigns = await tx.campaign.findMany({
        where: params.campaignId === undefined ? { status: 'open' } : { id: params.campaignId },
        select: { id: true, name: true, dueAt: true },
        orderBy: [{ dueAt: 'asc' }],
        take: 100,
      });
      if (campaigns.length === 0) {
        return { rows: [], truncated: false, asOf: ctx.now, snapshotId: null, withheldForScope: 0 };
      }
      const ids = Prisma.join(campaigns.map((c) => Prisma.sql`${c.id}::uuid`));
      // Aggregated in SQL: a campaign's assignment table is one row per item
      // per reviewer and is not read into memory to be counted.
      const assignments = await tx.$queryRaw<
        { campaignId: string; personId: string; assigned: number; pending: number }[]
      >(Prisma.sql`
        SELECT i."campaignId", r."personId",
               count(*)::int AS assigned,
               count(*) FILTER (WHERE i."status" = 'pending')::int AS pending
          FROM "CampaignItemReviewer" r
          JOIN "CampaignItem" i ON i."id" = r."itemId"
         WHERE r."unassignedAt" IS NULL AND i."campaignId" IN (${ids})
         GROUP BY 1, 2`);
      const decisions = await tx.$queryRaw<
        { campaignId: string; personId: string; decided: number; last: Date | null }[]
      >(Prisma.sql`
        SELECT i."campaignId", d."personId", count(*)::int AS decided, max(d."decidedAt") AS last
          FROM "CampaignDecision" d
          JOIN "CampaignItem" i ON i."id" = d."itemId"
         WHERE i."campaignId" IN (${ids})
         GROUP BY 1, 2`);
      const admitted = await admittedFor(tx, ctx.scope);
      // A REVIEWER IS A PERSON, and "who has not done their review" is about
      // them: a scoped reader sees the reviewers they are scoped to, as the
      // campaign page's quality signals do.
      const visible = assignments.filter((a) => admitted === 'all' || admitted.has(a.personId));
      const decidedBy = new Map(decisions.map((d) => [`${d.campaignId}|${d.personId}`, d]));
      const names = await personNames(tx, visible.map((a) => a.personId));
      const campaignById = new Map(campaigns.map((c) => [c.id, c]));
      const rows: ReportRow[] = visible
        .map((a) => {
          const campaign = campaignById.get(a.campaignId)!;
          const decided = decidedBy.get(`${a.campaignId}|${a.personId}`);
          return {
            campaign: campaign.name,
            due_at: campaign.dueAt.toISOString(),
            reviewer: names.get(a.personId) ?? a.personId,
            assigned: a.assigned,
            pending: a.pending,
            decided_by_reviewer: decided?.decided ?? 0,
            percent_complete: a.assigned === 0 ? 100 : Math.round(((a.assigned - a.pending) / a.assigned) * 100),
            last_decision_at: iso(decided?.last ?? null),
          };
        })
        .sort(
          (a, b) =>
            String(a.campaign).localeCompare(String(b.campaign)) ||
            Number(a.percent_complete) - Number(b.percent_complete),
        );
      return {
        ...cap(rows, ctx.limit),
        asOf: ctx.now,
        snapshotId: null,
        withheldForScope: assignments.length - visible.length,
      };
    });
  },
};

// ---- (e) privileged or classified access holders -----------------------------------

const privilegedHolders: ReportDefinition = {
  id: 'privileged_holders',
  family: 'govern',
  source: 'snapshot',
  columns: [
    { key: 'person', type: 'text' },
    { key: 'system', type: 'text' },
    { key: 'resource_kind', type: 'text' },
    { key: 'resource', type: 'text' },
    { key: 'state', type: 'text' },
    { key: 'granted_through', type: 'text' },
    { key: 'observed_at', type: 'datetime' },
    { key: 'last_certified_at', type: 'datetime' },
  ],
  async run(ctx) {
    const params = REPORT_PARAMS.privileged_holders.parse(ctx.params);
    return withTenant(ctx.tenantId, async (tx) => {
      const snapshot = await readableSnapshot(tx);
      const admitted = await admittedFor(tx, ctx.scope);
      const base = {
        snapshotId: snapshot.id,
        privileged: true,
        ...(params.systemId === undefined ? {} : { systemId: params.systemId }),
      };
      // Scoped in the query, keeping accounts that belong to nobody for the
      // reason `scopeSystemAccessRows` gives.
      const where =
        admitted === 'all'
          ? base
          : { ...base, OR: [{ personId: null }, { personId: { in: [...admitted] } }] };
      const [holdings, total] = await Promise.all([
        tx.holding.findMany({
          where,
          include: { attributions: true },
          orderBy: [{ systemId: 'asc' }, { resourceName: 'asc' }, { subjectKey: 'asc' }],
          take: ctx.limit + 1,
        }),
        tx.holding.count({ where: base }),
      ]);
      const visibleCount = admitted === 'all' ? total : await tx.holding.count({ where });
      const names = await personNames(tx, holdings.map((h) => h.personId).filter((p): p is string => p !== null));
      const certifications = await tx.holdingCertification.findMany({
        where: { systemId: { in: [...new Set(holdings.map((h) => h.systemId))] } },
        select: { subjectRefId: true, systemId: true, resourceKind: true, resourceId: true, lastCertifiedAt: true },
      });
      const certified = new Map(
        certifications.map((c) => [`${c.subjectRefId}|${c.systemId}|${c.resourceKind}|${c.resourceId}`, c.lastCertifiedAt]),
      );
      const systems = systemNames(snapshot);
      const rows: ReportRow[] = holdings.map((h) => ({
        person:
          h.personId === null
            ? `an account with no person (${h.accountRef ?? 'unknown'})`
            : (names.get(h.personId) ?? 'a person no longer recorded'),
        system: systems.get(h.systemId) ?? h.systemId,
        resource_kind: h.resourceKind,
        resource: h.resourceName,
        state: h.state,
        granted_through: summariseAttributions(
          h.attributions.map((a) => ({
            kind: a.kind as AttributionDraft['kind'],
            refType: a.refType,
            refId: a.refId,
            detail: a.detail as Record<string, unknown>,
            resolvedAt: a.resolvedAt,
          })),
        ),
        observed_at: h.observedAt.toISOString(),
        last_certified_at: iso(
          certified.get(`${h.personId ?? h.accountRef ?? ''}|${h.systemId}|${h.resourceKind}|${h.resourceId}`),
        ),
      }));
      return {
        ...cap(rows, ctx.limit),
        asOf: snapshot.asOf,
        snapshotId: snapshot.id,
        withheldForScope: total - visibleCount,
      };
    });
  },
};

// ---- (f) sign-in failures and lockouts -----------------------------------------------

/** The audit actions this report reads, each as an exact prefix with outcome `failure`. */
export const SIGN_IN_FAILURE_ACTIONS = [
  'auth.login',
  'auth.mfa_failed',
  'auth.lockout',
  'auth.factor_lockout',
  'ldap.bind',
] as const;

const signInFailures: ReportDefinition = {
  id: 'sign_in_failures',
  family: 'audit',
  source: 'live',
  columns: [
    { key: 'occurred_at', type: 'datetime' },
    { key: 'event', type: 'text' },
    { key: 'account', type: 'text' },
    { key: 'source_ip', type: 'text' },
    { key: 'reason', type: 'text' },
    { key: 'locked_until', type: 'datetime' },
  ],
  async run(ctx) {
    const params = REPORT_PARAMS.sign_in_failures.parse(ctx.params);
    const to = ctx.now;
    const from = new Date(to.getTime() - params.days * 86_400_000);
    return withTenant(ctx.tenantId, async (tx) => {
      // The audit search's own statement, once per action: each is a range
      // read on the action index, newest first, bounded by the row limit.
      const batches: AuditEventRow[][] = [];
      for (const action of SIGN_IN_FAILURE_ACTIONS) {
        batches.push(
          await tx.$queryRaw<AuditEventRow[]>(
            auditSearchSql(
              { actionPrefix: action, outcome: 'failure', from, to },
              { limit: ctx.limit + 1, order: 'desc' },
            ),
          ),
        );
      }
      const events = batches.flat().sort((a, b) => b.sequence - a.sequence);
      const userIds = [
        ...new Set(
          events.flatMap((e) => [e.actorUserId, e.targetType === 'User' ? e.targetId : null]).filter(
            (id): id is string => id !== null,
          ),
        ),
      ];
      const users =
        userIds.length === 0
          ? []
          : await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, login: true } });
      const loginById = new Map(users.map((u) => [u.id, u.login]));
      const text = (payload: unknown, key: string): string | null => {
        const value = (payload as Record<string, unknown> | null)?.[key];
        return typeof value === 'string' ? value : null;
      };
      const rows: ReportRow[] = events.map((e) => {
        const userId = e.targetType === 'User' && e.targetId !== null ? e.targetId : e.actorUserId;
        return {
          occurred_at: e.occurredAt.toISOString(),
          event: e.action,
          account: (userId === null ? null : loginById.get(userId)) ?? text(e.payload, 'login'),
          source_ip: e.sourceIp,
          reason: text(e.payload, 'reason'),
          locked_until: text(e.payload, 'lockedUntil'),
        };
      });
      return { ...cap(rows, ctx.limit), asOf: ctx.now, snapshotId: null, withheldForScope: 0 };
    });
  },
};

export const REPORTS: Record<ReportId, ReportDefinition> = {
  access_holders: accessHolders,
  leavers_with_accounts: leaversWithAccounts,
  orphan_accounts: orphanAccounts,
  review_completion: reviewCompletion,
  privileged_holders: privilegedHolders,
  sign_in_failures: signInFailures,
};
