import { Prisma, withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { conditionSchema } from '../provision/condition.js';
import { currentTenant } from '../tenant-context.js';
import { readableSnapshot, SnapshotNotReadableError } from './readable.js';
import { SYNTRA_SYSTEM_ID } from './types.js';

/**
 * Role mining: candidate rules from the access people already hold.
 *
 * An analysis run reads the newest complete snapshot and looks for sets of
 * people who share contract attributes (one attribute, or a pair on the same
 * contract) or an organizational unit (with everything under it), of whom a
 * large share hold the same entitlement, group or application WITHOUT a rule
 * explaining it. Each such set and resource is a suggestion.
 *
 * Nothing here grants anything. "Create rule" returns a prefill for the
 * ordinary editor, where the preview, change control and approvals apply.
 *
 * The counting is done in PostgreSQL, in one statement per cohort family, so a
 * tenant of 50,000 people never has its holdings loaded into this process.
 * What comes back is the short list of (cohort, resource) pairs that already
 * pass the thresholds.
 *
 * The algorithm, in full:
 *
 *  1. A COHORT is the people (active, with a contract in force today) whose
 *     contract has `department = X`, or `X and jobTitle = Y` on the same
 *     contract, compared trimmed and case-folded the way `evaluateCondition`
 *     compares them. For applications it is instead the people whose login
 *     sits in organizational unit U or a unit below it.
 *  2. A cohort smaller than `minGroupSize` is never considered.
 *  3. For each cohort and resource: `holders` = members holding it in the
 *     snapshot; `explained` = holders whose holding a live rule, group rule
 *     or group/org-unit assignment explains. A candidate needs
 *     `holders / size >= minConfidence` and `holders - explained >= minSupport`.
 *  4. A pair is dropped when one of its two attributes alone already passes
 *     for the same resource; an org unit is dropped when a unit above it
 *     passes. The broader rule is the one offered.
 *  5. Entitlements of one target with the same condition become one
 *     suggestion (one business rule can grant several).
 *
 * Deterministic: the same snapshot, contracts and settings give the same list
 * in the same order.
 */

export const ROLE_MINING_JOB = 'govern.role_mining.run';

export type RoleMiningKind = 'businessRule' | 'groupRule' | 'appAssignment';
export type HoldingVia = 'rule' | 'request' | 'direct' | 'source' | 'unexplained';

/** The contract fields a cohort is built from, and their columns. */
const CONTRACT_FIELDS = {
  'contract.department': 'department',
  'contract.jobTitle': 'jobTitle',
  'contract.location': 'location',
  'contract.employer': 'employer',
  'contract.costCentre': 'costCentre',
} as const;
export type MiningContractField = keyof typeof CONTRACT_FIELDS;
const FIELD_NAMES = Object.keys(CONTRACT_FIELDS) as MiningContractField[];

/** The most suggestions one run keeps. */
export const MAX_SUGGESTIONS = 200;
/** The most raw candidates one statement returns, before pruning. */
const MAX_CANDIDATES = 5000;
/** A run that has not finished in this long is treated as dead. */
const STALE_RUN_MS = 60 * 60 * 1000;
/** Postgres' own limit on one analysis statement. */
const STATEMENT_TIMEOUT = '10min';
const TRANSACTION_TIMEOUT_MS = 15 * 60 * 1000;

export interface RoleMiningThresholds {
  minGroupSize: number;
  minConfidencePercent: number;
  minSupport: number;
  includePairs: boolean;
}

export interface RoleMiningSettingsInput {
  minGroupSize?: number | undefined;
  minConfidencePercent?: number | undefined;
  minSupport?: number | undefined;
  includePairs?: boolean | undefined;
  runAfterSnapshot?: boolean | undefined;
}

/** One resource of a suggestion, with its numbers. */
export interface SuggestionResource {
  resourceKind: string;
  resourceId: string;
  resourceName: string;
  /** The dismissal key for this condition and resource. */
  key: string;
  holders: number;
  via: Record<HoldingVia, number>;
  /** Members whose holding the snapshot could not confirm either way. */
  unknown: number;
  /** Members who do not hold it: the people a rule would give it to. */
  lacking: number;
  confidence: number;
  privileged: boolean;
}

export interface SodConflict {
  ruleId: string;
  ruleName: string;
  severity: string;
  resourceId: string;
  /** Members who would gain the resource and already hold the other side. */
  people: number;
}

/** A leaf of the condition, as stored: the display value and the folded one. */
interface CohortTerm {
  field: MiningContractField;
  value: string;
  normalized: string;
}

type Cohort =
  | { type: 'contract'; terms: CohortTerm[] }
  | { type: 'orgUnit'; orgUnitId: string; orgUnitName: string };

export class RoleMiningRefusedError extends Error {
  constructor(
    readonly code:
      | 'run_in_progress'
      | 'not_found'
      | 'blocked'
      | 'dismissed'
      | 'invalid_condition',
    message: string,
  ) {
    super(message);
    this.name = 'RoleMiningRefusedError';
  }
}

// ---- settings ---------------------------------------------------------------------

/** Get-or-create the tenant's single row. */
export async function roleMiningSettings(tx: TenantClient) {
  const tenantId = await currentTenant(tx);
  const existing = await tx.roleMiningSettings.findUnique({ where: { tenantId } });
  if (existing !== null) return existing;
  return tx.roleMiningSettings.create({ data: { tenantId } });
}

const SETTING_KEYS: readonly (keyof RoleMiningSettingsInput)[] = [
  'minGroupSize',
  'minConfidencePercent',
  'minSupport',
  'includePairs',
  'runAfterSnapshot',
];

export async function updateRoleMiningSettings(
  tenantId: string,
  actorUserId: string | null,
  input: RoleMiningSettingsInput,
) {
  return withTenant(tenantId, async (tx) => {
    const before = await roleMiningSettings(tx);
    const data = Object.fromEntries(
      Object.entries(input).filter(
        ([key, value]) =>
          value !== undefined && (SETTING_KEYS as readonly string[]).includes(key),
      ),
    ) as Prisma.RoleMiningSettingsUpdateInput;
    const after = await tx.roleMiningSettings.update({ where: { tenantId }, data });

    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of SETTING_KEYS) {
      if (before[key] !== after[key]) changed[key] = { from: before[key], to: after[key] };
    }
    await recordEvent(tx, {
      actorUserId,
      action: 'govern.role_mining.settings_update',
      targetType: 'RoleMiningSettings',
      targetId: after.id,
      outcome: 'success',
      sourceIp: null,
      payload: { changed },
    });
    return after;
  });
}

// ---- runs ---------------------------------------------------------------------------

/**
 * Records a queued run. One at a time per tenant: a queued or running run
 * younger than an hour refuses another.
 */
export async function startRoleMiningRun(
  tenantId: string,
  input: { actorUserId: string | null; trigger: 'manual' | 'snapshot'; now?: Date },
) {
  const now = input.now ?? new Date();
  return withTenant(tenantId, async (tx) => {
    // Serialise starts for this tenant, so two clicks make one run.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`role-mining/${tenantId}`}))`;
    const busy = await tx.roleMiningRun.findFirst({
      where: {
        status: { in: ['queued', 'running'] },
        createdAt: { gt: new Date(now.getTime() - STALE_RUN_MS) },
      },
      select: { id: true },
    });
    if (busy !== null) {
      throw new RoleMiningRefusedError(
        'run_in_progress',
        `Analysis ${busy.id.slice(0, 8)} is still running. Wait for it to finish.`,
      );
    }
    const run = await tx.roleMiningRun.create({
      data: {
        tenantId,
        trigger: input.trigger,
        status: 'queued',
        requestedByUserId: input.actorUserId,
        createdAt: now,
      },
    });
    if (input.trigger === 'manual') {
      await recordEvent(tx, {
        actorUserId: input.actorUserId,
        action: 'govern.role_mining.run_start',
        targetType: 'RoleMiningRun',
        targetId: run.id,
        outcome: 'success',
        sourceIp: null,
        payload: {},
      });
    }
    return run;
  });
}

/** Marks a run failed with a message a person can act on. */
async function failRun(tenantId: string, runId: string, message: string, now: Date) {
  await withTenant(tenantId, (tx) =>
    tx.roleMiningRun.update({
      where: { id: runId },
      data: { status: 'failed', error: message, finishedAt: now },
    }),
  );
}

/**
 * Runs a queued analysis to completion. Any failure is written to the run and
 * returned rather than thrown, so a job that fails here is not retried into
 * the same failure.
 */
export async function executeRoleMiningRun(
  tenantId: string,
  runId: string,
  options: { now?: Date } = {},
): Promise<{ status: 'complete' | 'failed' | 'skipped'; suggestions: number }> {
  const now = options.now ?? new Date();
  const run = await withTenant(tenantId, (tx) =>
    tx.roleMiningRun.findUnique({ where: { id: runId } }),
  );
  // Another tenant's run id resolves to nothing under RLS, and so does a run
  // that was deleted with its tenant.
  if (run === null || run.status !== 'queued') return { status: 'skipped', suggestions: 0 };

  let snapshot: { id: string; asOf: Date };
  let settings: Awaited<ReturnType<typeof roleMiningSettings>>;
  try {
    ({ snapshot, settings } = await withTenant(tenantId, async (tx) => {
      const found = await readableSnapshot(tx);
      const current = await roleMiningSettings(tx);
      await tx.roleMiningRun.update({
        where: { id: runId },
        data: {
          status: 'running',
          startedAt: now,
          snapshotId: found.id,
          snapshotAsOf: found.asOf,
          thresholds: {
            minGroupSize: current.minGroupSize,
            minConfidencePercent: current.minConfidencePercent,
            minSupport: current.minSupport,
            includePairs: current.includePairs,
          },
        },
      });
      return { snapshot: { id: found.id, asOf: found.asOf }, settings: current };
    }));
  } catch (cause) {
    const message =
      cause instanceof SnapshotNotReadableError
        ? 'No complete snapshot. Build one under Snapshots, then run the analysis again.'
        : `Analysis failed: ${(cause as Error).message}`;
    await failRun(tenantId, runId, message, now);
    return { status: 'failed', suggestions: 0 };
  }

  try {
    const result = await withTenant(
      tenantId,
      async (tx) => {
        // `set_config(..., true)` is SET LOCAL with the value bound.
        await tx.$queryRaw`SELECT set_config('statement_timeout', ${STATEMENT_TIMEOUT}, true)`;
        return analyse(tx, tenantId, snapshot.id, settings, now);
      },
      { timeoutMs: TRANSACTION_TIMEOUT_MS },
    );

    await withTenant(tenantId, async (tx) => {
      if (result.suggestions.length > 0) {
        await tx.roleMiningSuggestion.createMany({
          data: result.suggestions.map((s, index) => ({
            tenantId,
            runId,
            rank: index + 1,
            kind: s.kind,
            systemId: s.systemId,
            systemName: s.systemName,
            conditionKey: s.conditionKey,
            condition: s.condition as Prisma.InputJsonValue,
            matchCount: s.matchCount,
            resources: s.resources as unknown as Prisma.InputJsonValue,
            gainCount: s.gainCount,
            confidence: s.confidence,
            sodConflicts: s.sodConflicts as unknown as Prisma.InputJsonValue,
            privileged: s.privileged,
            blockedReason: s.blockedReason,
          })),
        });
      }
      await tx.roleMiningRun.update({
        where: { id: runId },
        data: {
          status: 'complete',
          finishedAt: new Date(),
          populationCount: result.population,
          suggestionCount: result.suggestions.length,
          suppressedCount: result.suppressed,
        },
      });
    });
    return { status: 'complete', suggestions: result.suggestions.length };
  } catch (cause) {
    await failRun(tenantId, runId, `Analysis failed: ${(cause as Error).message}`, new Date());
    return { status: 'failed', suggestions: 0 };
  }
}

/** Start and run in one go, for the scheduled path that is already a job. */
export async function runRoleMiningAfterSnapshot(
  tenantId: string,
  options: { now?: Date } = {},
): Promise<{ status: string; suggestions: number }> {
  const enabled = await withTenant(tenantId, async (tx) => (await roleMiningSettings(tx)).runAfterSnapshot);
  if (!enabled) return { status: 'disabled', suggestions: 0 };
  let runId: string;
  try {
    runId = (await startRoleMiningRun(tenantId, { actorUserId: null, trigger: 'snapshot', ...options })).id;
  } catch (cause) {
    if (cause instanceof RoleMiningRefusedError) return { status: 'skipped', suggestions: 0 };
    throw cause;
  }
  return executeRoleMiningRun(tenantId, runId, options);
}

// ---- the analysis -------------------------------------------------------------------

interface DraftSuggestion {
  kind: RoleMiningKind;
  systemId: string;
  systemName: string;
  conditionKey: string;
  condition: unknown;
  cohort: Cohort;
  matchCount: number;
  resources: SuggestionResource[];
  gainCount: number;
  confidence: number;
  sodConflicts: SodConflict[];
  privileged: boolean;
  blockedReason: 'sod_conflict' | 'privileged' | null;
}

interface CandidateRow {
  f1: string;
  n1: string;
  d1: string;
  f2: string;
  n2: string;
  d2: string;
  size: number;
  system_id: string;
  resource_kind: string;
  resource_id: string;
  held: number;
  via_rule: number;
  via_request: number;
  via_direct: number;
  via_source: number;
  via_unexplained: number;
  unknown: number;
  privileged: boolean;
}

interface OrgCandidateRow {
  unit_id: string;
  size: number;
  system_id: string;
  resource_kind: string;
  resource_id: string;
  held: number;
  via_rule: number;
  via_request: number;
  via_direct: number;
  via_source: number;
  via_unexplained: number;
  unknown: number;
  privileged: boolean;
}

/** Trim the way `normalise` in condition.ts does, for the characters HR data carries. */
const TRIM = Prisma.sql`E' \\t\\r\\n'`;

const dateOnly = (d: Date) => d.toISOString().slice(0, 10);

/** The SQL fragment that sorts a holding into one "through what" bucket. */
const VIA_CASE = Prisma.sql`
  CASE
    WHEN bool_or((a.kind = 'business_rule' AND a.detail->>'ruleEnabled' = 'true')
                 OR a.kind IN ('group_inheritance', 'org_unit_inheritance')) THEN 'rule'
    WHEN bool_or(a.kind IN ('request', 'delegated_admin', 'auto_granted')) THEN 'request'
    WHEN bool_or(a.kind IN ('direct_assignment', 'manual')) THEN 'direct'
    WHEN bool_or(a.kind = 'directory_source') THEN 'source'
    ELSE 'unexplained'
  END`;

const AGG_COLUMNS = Prisma.sql`
  count(*) FILTER (WHERE h.state = 'held')::int AS held,
  count(*) FILTER (WHERE h.state = 'held' AND h.via = 'rule')::int AS via_rule,
  count(*) FILTER (WHERE h.state = 'held' AND h.via = 'request')::int AS via_request,
  count(*) FILTER (WHERE h.state = 'held' AND h.via = 'direct')::int AS via_direct,
  count(*) FILTER (WHERE h.state = 'held' AND h.via = 'source')::int AS via_source,
  count(*) FILTER (WHERE h.state = 'held' AND h.via = 'unexplained')::int AS via_unexplained,
  count(*) FILTER (WHERE h.state = 'unknown')::int AS unknown,
  bool_or(h.privileged) AS privileged`;

/** Every single field and, when asked, every pair of fields in a fixed order. */
function cohortShapes(includePairs: boolean): Prisma.Sql {
  const column = (field: MiningContractField) =>
    // eslint-disable-next-line no-restricted-syntax -- a column alias from the fixed CONTRACT_FIELDS map, never input
    Prisma.raw(`c.${CONTRACT_FIELDS[field].replace(/([A-Z])/g, '_$1').toLowerCase()}`);
  const rows: Prisma.Sql[] = FIELD_NAMES.map(
    (f) => Prisma.sql`(${f}::text, ${column(f)}, ''::text, ''::text)`,
  );
  if (includePairs) {
    FIELD_NAMES.forEach((a, i) => {
      for (const b of FIELD_NAMES.slice(i + 1)) {
        rows.push(Prisma.sql`(${a}::text, ${column(a)}, ${b}::text, ${column(b)})`);
      }
    });
  }
  return Prisma.join(rows, ',\n');
}

/** Candidates over contract-attribute cohorts: entitlements and Syntra groups. */
async function contractCandidates(
  tx: TenantClient,
  tenantId: string,
  snapshotId: string,
  thresholds: RoleMiningThresholds,
  today: string,
): Promise<CandidateRow[]> {
  return tx.$queryRaw<CandidateRow[]>`
    WITH c AS (
      SELECT ct."personId" AS person_id,
             NULLIF(btrim(ct."department", ${TRIM}), '') AS department,
             NULLIF(btrim(ct."jobTitle", ${TRIM}), '') AS job_title,
             NULLIF(btrim(ct."location", ${TRIM}), '') AS location,
             NULLIF(btrim(ct."employer", ${TRIM}), '') AS employer,
             NULLIF(btrim(ct."costCentre", ${TRIM}), '') AS cost_centre
      FROM "Contract" ct
      JOIN "Person" p ON p.id = ct."personId" AND p."tenantId" = ${tenantId}::uuid
      WHERE ct."tenantId" = ${tenantId}::uuid
        AND p.status = 'active'
        AND ct."startDate" <= ${today}::date
        AND (ct."endDate" IS NULL OR ct."endDate" >= ${today}::date)
    ),
    k AS (
      SELECT c.person_id, x.f1, x.v1, x.f2, x.v2
      FROM c CROSS JOIN LATERAL (VALUES ${cohortShapes(thresholds.includePairs)}) AS x(f1, v1, f2, v2)
      WHERE x.v1 IS NOT NULL AND x.v2 IS NOT NULL
    ),
    cohort AS (
      SELECT f1, lower(v1) AS n1, f2, lower(v2) AS n2,
             min(v1) AS d1, min(v2) AS d2, count(DISTINCT person_id)::int AS size
      FROM k
      GROUP BY f1, lower(v1), f2, lower(v2)
      HAVING count(DISTINCT person_id) >= ${thresholds.minGroupSize}::int
    ),
    m AS (
      SELECT DISTINCT k.person_id, co.f1, co.n1, co.f2, co.n2
      FROM k JOIN cohort co
        ON co.f1 = k.f1 AND co.n1 = lower(k.v1) AND co.f2 = k.f2 AND co.n2 = lower(k.v2)
    ),
    h AS (
      SELECT hd."personId" AS person_id, hd."systemId" AS system_id,
             hd."resourceKind" AS resource_kind, hd."resourceId" AS resource_id,
             hd.state, hd.privileged, ${VIA_CASE} AS via
      FROM "Holding" hd
      LEFT JOIN "HoldingAttribution" a ON a."holdingId" = hd.id AND a."tenantId" = ${tenantId}::uuid
      WHERE hd."tenantId" = ${tenantId}::uuid
        AND hd."snapshotId" = ${snapshotId}::uuid
        AND hd."personId" IS NOT NULL
        AND (hd."resourceKind" = 'targetEntitlement'
             OR (hd."resourceKind" = 'syntraGroup' AND hd."systemId" = ${SYNTRA_SYSTEM_ID}))
      GROUP BY hd.id
    ),
    res AS (
      SELECT system_id, resource_kind, resource_id FROM h
      WHERE state = 'held' AND via <> 'rule'
      GROUP BY system_id, resource_kind, resource_id
      HAVING count(*) >= ${thresholds.minSupport}::int
    ),
    agg AS (
      SELECT m.f1, m.n1, m.f2, m.n2, h.system_id, h.resource_kind, h.resource_id, ${AGG_COLUMNS}
      FROM h
      JOIN res USING (system_id, resource_kind, resource_id)
      JOIN m ON m.person_id = h.person_id
      GROUP BY m.f1, m.n1, m.f2, m.n2, h.system_id, h.resource_kind, h.resource_id
    )
    SELECT agg.*, co.size, co.d1, co.d2
    FROM agg JOIN cohort co USING (f1, n1, f2, n2)
    WHERE agg.held >= ${thresholds.minConfidencePercent / 100}::float8 * co.size
      AND agg.held - agg.via_rule >= ${thresholds.minSupport}::int
    ORDER BY agg.held - agg.via_rule DESC, agg.held::float8 / co.size DESC,
             agg.f1, agg.n1, agg.f2, agg.n2, agg.system_id, agg.resource_id
    LIMIT ${MAX_CANDIDATES}::int`;
}

/**
 * People and the organizational units their logins sit in, with every unit
 * above. The fragment both the analysis and the people list use.
 */
function orgMembershipSql(tenantId: string): Prisma.Sql {
  return Prisma.sql`
    tree AS (
      SELECT o.id AS unit_id, o.id AS ancestor_id, 0 AS depth
      FROM "OrgUnit" o WHERE o."tenantId" = ${tenantId}::uuid
      UNION ALL
      SELECT t.unit_id, o."parentId", t.depth + 1
      FROM tree t JOIN "OrgUnit" o ON o.id = t.ancestor_id AND o."tenantId" = ${tenantId}::uuid
      WHERE o."parentId" IS NOT NULL AND t.depth < 32
    ),
    eff AS (
      SELECT DISTINCT u."personId" AS person_id, COALESCE(u."orgUnitId", p."orgUnitId") AS unit_id
      FROM "User" u
      JOIN "Person" p ON p.id = u."personId" AND p."tenantId" = ${tenantId}::uuid
      WHERE u."tenantId" = ${tenantId}::uuid
        AND u.status = 'active' AND p.status = 'active'
        AND COALESCE(u."orgUnitId", p."orgUnitId") IS NOT NULL
    ),
    om AS (
      SELECT DISTINCT eff.person_id, tree.ancestor_id AS unit_id
      FROM eff JOIN tree ON tree.unit_id = eff.unit_id
    )`;
}

/** Candidates over organizational-unit cohorts: applications. */
async function orgUnitCandidates(
  tx: TenantClient,
  tenantId: string,
  snapshotId: string,
  thresholds: RoleMiningThresholds,
): Promise<OrgCandidateRow[]> {
  return tx.$queryRaw<OrgCandidateRow[]>`
    WITH RECURSIVE ${orgMembershipSql(tenantId)},
    cohort AS (
      SELECT om.unit_id, count(*)::int AS size
      FROM om JOIN "OrgUnit" o ON o.id = om.unit_id AND o.status = 'active'
      GROUP BY om.unit_id
      HAVING count(*) >= ${thresholds.minGroupSize}::int
    ),
    h AS (
      SELECT hd."personId" AS person_id, hd."systemId" AS system_id,
             hd."resourceKind" AS resource_kind, hd."resourceId" AS resource_id,
             hd.state, hd.privileged, ${VIA_CASE} AS via
      FROM "Holding" hd
      LEFT JOIN "HoldingAttribution" a ON a."holdingId" = hd.id AND a."tenantId" = ${tenantId}::uuid
      WHERE hd."tenantId" = ${tenantId}::uuid
        AND hd."snapshotId" = ${snapshotId}::uuid
        AND hd."personId" IS NOT NULL
        AND hd."resourceKind" = 'application'
      GROUP BY hd.id
    ),
    res AS (
      SELECT system_id, resource_kind, resource_id FROM h
      WHERE state = 'held' AND via <> 'rule'
      GROUP BY system_id, resource_kind, resource_id
      HAVING count(*) >= ${thresholds.minSupport}::int
    ),
    agg AS (
      SELECT om.unit_id, h.system_id, h.resource_kind, h.resource_id, ${AGG_COLUMNS}
      FROM h
      JOIN res USING (system_id, resource_kind, resource_id)
      JOIN om ON om.person_id = h.person_id
      JOIN cohort co ON co.unit_id = om.unit_id
      GROUP BY om.unit_id, h.system_id, h.resource_kind, h.resource_id
    )
    SELECT agg.*, co.size
    FROM agg JOIN cohort co USING (unit_id)
    WHERE agg.held >= ${thresholds.minConfidencePercent / 100}::float8 * co.size
      AND agg.held - agg.via_rule >= ${thresholds.minSupport}::int
    ORDER BY agg.held - agg.via_rule DESC, agg.held::float8 / co.size DESC, agg.unit_id, agg.resource_id
    LIMIT ${MAX_CANDIDATES}::int`;
}

/**
 * The person ids a cohort describes, as a SQL fragment selecting `person_id`.
 * Used for the people list, the gain count and the SoD check, so the three
 * agree with each other about who is in the set.
 */
function cohortMembersSql(tenantId: string, cohort: Cohort, today: string): Prisma.Sql {
  if (cohort.type === 'orgUnit') {
    return Prisma.sql`
      SELECT person_id FROM (
        WITH RECURSIVE ${orgMembershipSql(tenantId)}
        SELECT DISTINCT om.person_id FROM om WHERE om.unit_id = ${cohort.orgUnitId}::uuid
      ) members`;
  }
  const terms = cohort.terms.map(
    (t) =>
      // eslint-disable-next-line no-restricted-syntax -- a column name from the fixed CONTRACT_FIELDS map, never input
      Prisma.sql`lower(btrim(ct.${Prisma.raw(`"${CONTRACT_FIELDS[t.field]}"`)}, ${TRIM})) = ${t.normalized}`,
  );
  return Prisma.sql`
    SELECT DISTINCT ct."personId" AS person_id
    FROM "Contract" ct
    JOIN "Person" p ON p.id = ct."personId" AND p."tenantId" = ${tenantId}::uuid
    WHERE ct."tenantId" = ${tenantId}::uuid
      AND p.status = 'active'
      AND ct."startDate" <= ${today}::date
      AND (ct."endDate" IS NULL OR ct."endDate" >= ${today}::date)
      AND ${Prisma.join(terms, ' AND ')}`;
}

/** `(systemId, resourceKind, resourceId)` triples as a SQL VALUES list. */
function triples(items: readonly { systemId: string; resourceKind: string; resourceId: string }[]) {
  return Prisma.join(
    items.map((i) => Prisma.sql`(${i.systemId}::text, ${i.resourceKind}::text, ${i.resourceId}::text)`),
  );
}

/** Members of the cohort lacking at least one of the resources. */
async function countGain(
  tx: TenantClient,
  tenantId: string,
  snapshotId: string,
  cohort: Cohort,
  systemId: string,
  resources: readonly SuggestionResource[],
  today: string,
): Promise<number> {
  const wanted = triples(resources.map((r) => ({ systemId, resourceKind: r.resourceKind, resourceId: r.resourceId })));
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (${cohortMembersSql(tenantId, cohort, today)}) co
    WHERE EXISTS (
      SELECT 1 FROM (VALUES ${wanted}) AS w(system_id, resource_kind, resource_id)
      WHERE NOT EXISTS (
        SELECT 1 FROM "Holding" hd
        WHERE hd."tenantId" = ${tenantId}::uuid AND hd."snapshotId" = ${snapshotId}::uuid
          AND hd."personId" = co.person_id AND hd."systemId" = w.system_id
          AND hd."resourceKind" = w.resource_kind AND hd."resourceId" = w.resource_id))`;
  return row?.n ?? 0;
}

/** Members who would gain `resource` and already hold something on the other side. */
async function countSodConflicts(
  tx: TenantClient,
  tenantId: string,
  snapshotId: string,
  cohort: Cohort,
  resource: { systemId: string; resourceKind: string; resourceId: string },
  otherSide: readonly { systemId: string; resourceKind: string; resourceId: string }[],
  today: string,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (${cohortMembersSql(tenantId, cohort, today)}) co
    WHERE NOT EXISTS (
        SELECT 1 FROM "Holding" hd
        WHERE hd."tenantId" = ${tenantId}::uuid AND hd."snapshotId" = ${snapshotId}::uuid
          AND hd."personId" = co.person_id AND hd."systemId" = ${resource.systemId}
          AND hd."resourceKind" = ${resource.resourceKind} AND hd."resourceId" = ${resource.resourceId})
      AND EXISTS (
        SELECT 1 FROM "Holding" hd
        WHERE hd."tenantId" = ${tenantId}::uuid AND hd."snapshotId" = ${snapshotId}::uuid
          AND hd."personId" = co.person_id AND hd.state = 'held'
          AND (hd."systemId", hd."resourceKind", hd."resourceId") IN (VALUES ${triples(otherSide)}))`;
  return row?.n ?? 0;
}

export function dismissalKey(
  kind: RoleMiningKind,
  systemId: string,
  conditionKey: string,
  resourceKind: string,
  resourceId: string,
): string {
  return `${kind}|${systemId}|${conditionKey}|${resourceKind}:${resourceId}`;
}

function resourceFrom(
  row: Pick<
    CandidateRow,
    | 'resource_kind'
    | 'resource_id'
    | 'held'
    | 'via_rule'
    | 'via_request'
    | 'via_direct'
    | 'via_source'
    | 'via_unexplained'
    | 'unknown'
    | 'size'
    | 'privileged'
  >,
  name: string,
  key: string,
  classified: boolean,
): SuggestionResource {
  return {
    resourceKind: row.resource_kind,
    resourceId: row.resource_id,
    resourceName: name,
    key,
    holders: row.held,
    via: {
      rule: row.via_rule,
      request: row.via_request,
      direct: row.via_direct,
      source: row.via_source,
      unexplained: row.via_unexplained,
    },
    unknown: row.unknown,
    lacking: Math.max(0, row.size - row.held - row.unknown),
    confidence: row.size === 0 ? 0 : row.held / row.size,
    privileged: row.privileged || classified,
  };
}

/** The condition a business rule or group rule would carry, checked against the grammar. */
function conditionFor(terms: readonly CohortTerm[]): unknown {
  const condition = {
    all: terms.map((t) => ({ field: t.field, op: 'equals' as const, value: t.value })),
  };
  // Refused here rather than in the editor: a suggestion nobody can save is
  // not a suggestion.
  if (!conditionSchema.safeParse(condition).success) return null;
  return condition;
}

async function analyse(
  tx: TenantClient,
  tenantId: string,
  snapshotId: string,
  settings: RoleMiningThresholds,
  now: Date,
): Promise<{ suggestions: DraftSuggestion[]; suppressed: number; population: number }> {
  const today = dateOnly(now);
  const thresholds: RoleMiningThresholds = {
    minGroupSize: settings.minGroupSize,
    minConfidencePercent: settings.minConfidencePercent,
    minSupport: settings.minSupport,
    includePairs: settings.includePairs,
  };

  const [populationRow] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(DISTINCT ct."personId")::int AS n
    FROM "Contract" ct JOIN "Person" p ON p.id = ct."personId" AND p."tenantId" = ${tenantId}::uuid
    WHERE ct."tenantId" = ${tenantId}::uuid AND p.status = 'active'
      AND ct."startDate" <= ${today}::date
      AND (ct."endDate" IS NULL OR ct."endDate" >= ${today}::date)`;

  const contractRows = await contractCandidates(tx, tenantId, snapshotId, thresholds, today);
  const orgRows = await orgUnitCandidates(tx, tenantId, snapshotId, thresholds);

  // ---- the names and flags the rows need -------------------------------------------
  const entitlementIds = [
    ...new Set(contractRows.filter((r) => r.resource_kind === 'targetEntitlement').map((r) => r.resource_id)),
  ];
  const groupIds = [
    ...new Set(contractRows.filter((r) => r.resource_kind === 'syntraGroup').map((r) => r.resource_id)),
  ];
  const appIds = [...new Set(orgRows.map((r) => r.resource_id))];

  const [entitlements, groups, apps, units, dismissals, classifications, sodRules] = await Promise.all([
    tx.entitlement.findMany({
      where: { id: { in: entitlementIds } },
      select: { id: true, displayName: true, status: true, targetSystemId: true, target: { select: { name: true } } },
    }),
    tx.group.findMany({
      where: { id: { in: groupIds } },
      select: { id: true, name: true, status: true, sourceId: true },
    }),
    tx.application.findMany({
      where: { id: { in: appIds } },
      select: { id: true, name: true, status: true },
    }),
    tx.orgUnit.findMany({ select: { id: true, name: true, parentId: true, status: true } }),
    tx.roleMiningDismissal.findMany({ select: { key: true } }),
    tx.resourceClassification.findMany({
      where: { privileged: true },
      select: { systemId: true, resourceKind: true, resourceId: true },
    }),
    tx.sodRule.findMany({
      where: { enabled: true },
      select: {
        id: true,
        name: true,
        severity: true,
        functionA: { select: { resources: { select: { systemId: true, resourceKind: true, resourceId: true } } } },
        functionB: { select: { resources: { select: { systemId: true, resourceKind: true, resourceId: true } } } },
      },
    }),
  ]);

  const entitlementById = new Map(entitlements.map((e) => [e.id, e]));
  const groupById = new Map(groups.map((g) => [g.id, g]));
  const appById = new Map(apps.map((a) => [a.id, a]));
  const unitById = new Map(units.map((u) => [u.id, u]));
  const dismissed = new Set(dismissals.map((d) => d.key));
  const tripleKey = (systemId: string, kind: string, id: string) => `${systemId}|${kind}|${id}`;
  const privilegedSet = new Set(classifications.map((c) => tripleKey(c.systemId, c.resourceKind, c.resourceId)));
  let suppressed = 0;

  // ---- contract cohorts: prune pairs a single attribute already covers ------------
  const singleKey = (field: string, normalized: string, systemId: string, kind: string, id: string) =>
    `${field}=${normalized}|${tripleKey(systemId, kind, id)}`;
  const passingSingles = new Set(
    contractRows
      .filter((r) => r.f2 === '')
      .map((r) => singleKey(r.f1, r.n1, r.system_id, r.resource_kind, r.resource_id)),
  );

  const drafts = new Map<string, DraftSuggestion>();

  for (const row of contractRows) {
    if (
      row.f2 !== '' &&
      (passingSingles.has(singleKey(row.f1, row.n1, row.system_id, row.resource_kind, row.resource_id)) ||
        passingSingles.has(singleKey(row.f2, row.n2, row.system_id, row.resource_kind, row.resource_id)))
    ) {
      continue;
    }

    let kind: RoleMiningKind;
    let systemName: string;
    let resourceName: string;
    if (row.resource_kind === 'targetEntitlement') {
      const entitlement = entitlementById.get(row.resource_id);
      // An entitlement gone from the catalog, or one the target no longer
      // reports, cannot be named by a rule that saves.
      if (entitlement === undefined || entitlement.status !== 'present') continue;
      if (entitlement.targetSystemId !== row.system_id) continue;
      kind = 'businessRule';
      systemName = entitlement.target.name;
      resourceName = entitlement.displayName;
    } else {
      const group = groupById.get(row.resource_id);
      // A source-owned group's members are its source's to decide.
      if (group === undefined || group.status !== 'active' || group.sourceId !== null) continue;
      kind = 'groupRule';
      systemName = 'Syntra';
      resourceName = group.name;
    }

    const terms: CohortTerm[] = [
      { field: row.f1 as MiningContractField, value: row.d1, normalized: row.n1 },
      ...(row.f2 === '' ? [] : [{ field: row.f2 as MiningContractField, value: row.d2, normalized: row.n2 }]),
    ];
    const condition = conditionFor(terms);
    if (condition === null) continue;
    const conditionKey = terms.map((t) => `${t.field}=${t.normalized}`).join('&');
    const key = dismissalKey(kind, row.system_id, conditionKey, row.resource_kind, row.resource_id);
    if (dismissed.has(key)) {
      suppressed += 1;
      continue;
    }

    const resource = resourceFrom(
      row,
      resourceName,
      key,
      privilegedSet.has(tripleKey(row.system_id, row.resource_kind, row.resource_id)),
    );
    // One business rule per target and condition, granting every entitlement
    // that passed; a group's rule is about that group alone.
    const draftKey =
      kind === 'businessRule' ? `${kind}|${row.system_id}|${conditionKey}` : `${kind}|${row.resource_id}|${conditionKey}`;
    const existing = drafts.get(draftKey);
    if (existing !== undefined) {
      existing.resources.push(resource);
      continue;
    }
    drafts.set(draftKey, {
      kind,
      systemId: kind === 'groupRule' ? SYNTRA_SYSTEM_ID : row.system_id,
      systemName,
      conditionKey,
      condition,
      cohort: { type: 'contract', terms },
      matchCount: row.size,
      resources: [resource],
      gainCount: 0,
      confidence: 0,
      sodConflicts: [],
      privileged: false,
      blockedReason: null,
    });
  }

  // ---- org-unit cohorts: prune units an ancestor already covers --------------------
  const passingUnits = new Set(orgRows.map((r) => `${r.unit_id}|${r.resource_id}`));
  const ancestorsOf = (unitId: string): string[] => {
    const out: string[] = [];
    let current = unitById.get(unitId)?.parentId ?? null;
    let guard = 0;
    while (current !== null && guard < 32) {
      out.push(current);
      current = unitById.get(current)?.parentId ?? null;
      guard += 1;
    }
    return out;
  };

  for (const row of orgRows) {
    if (ancestorsOf(row.unit_id).some((a) => passingUnits.has(`${a}|${row.resource_id}`))) continue;
    const app = appById.get(row.resource_id);
    const unit = unitById.get(row.unit_id);
    if (app === undefined || app.status !== 'active' || unit === undefined) continue;
    const conditionKey = `orgUnit=${row.unit_id}`;
    const key = dismissalKey('appAssignment', row.system_id, conditionKey, row.resource_kind, row.resource_id);
    if (dismissed.has(key)) {
      suppressed += 1;
      continue;
    }
    drafts.set(`appAssignment|${row.resource_id}|${conditionKey}`, {
      kind: 'appAssignment',
      systemId: row.system_id,
      systemName: 'Syntra',
      conditionKey,
      condition: { orgUnitId: unit.id, orgUnitName: unit.name },
      cohort: { type: 'orgUnit', orgUnitId: unit.id, orgUnitName: unit.name },
      matchCount: row.size,
      resources: [
        resourceFrom(
          row,
          app.name,
          key,
          privilegedSet.has(tripleKey(row.system_id, row.resource_kind, row.resource_id)),
        ),
      ],
      gainCount: 0,
      confidence: 0,
      sodConflicts: [],
      privileged: false,
      blockedReason: null,
    });
  }

  // ---- rank, cap, then the per-suggestion figures ----------------------------------
  const supportOf = (d: DraftSuggestion) =>
    Math.max(...d.resources.map((r) => r.holders - r.via.rule));
  const ranked = [...drafts.values()]
    .map((d) => {
      d.resources.sort((a, b) => a.resourceName.localeCompare(b.resourceName) || a.resourceId.localeCompare(b.resourceId));
      d.confidence = Math.min(...d.resources.map((r) => r.confidence));
      d.privileged = d.resources.some((r) => r.privileged);
      return d;
    })
    .sort(
      (a, b) =>
        supportOf(b) - supportOf(a) ||
        b.confidence - a.confidence ||
        a.conditionKey.localeCompare(b.conditionKey) ||
        a.systemId.localeCompare(b.systemId) ||
        a.resources[0]!.resourceId.localeCompare(b.resources[0]!.resourceId),
    )
    .slice(0, MAX_SUGGESTIONS);

  const sides = sodRules.flatMap((rule) => [
    { rule, mine: rule.functionA.resources, other: rule.functionB.resources },
    { rule, mine: rule.functionB.resources, other: rule.functionA.resources },
  ]);

  for (const draft of ranked) {
    draft.gainCount =
      draft.resources.length === 1
        ? draft.resources[0]!.lacking
        : await countGain(tx, tenantId, snapshotId, draft.cohort, draft.systemId, draft.resources, today);

    for (const resource of draft.resources) {
      for (const side of sides) {
        const inSide = side.mine.some(
          (m) =>
            m.systemId === draft.systemId &&
            m.resourceKind === resource.resourceKind &&
            m.resourceId === resource.resourceId,
        );
        if (!inSide || side.other.length === 0) continue;
        // The suggestion itself grants both sides: everybody who gains gains
        // the conflict.
        const bothInSuggestion = draft.resources.some((r) =>
          side.other.some(
            (o) => o.systemId === draft.systemId && o.resourceKind === r.resourceKind && o.resourceId === r.resourceId,
          ),
        );
        const people = bothInSuggestion
          ? draft.gainCount
          : await countSodConflicts(
              tx,
              tenantId,
              snapshotId,
              draft.cohort,
              { systemId: draft.systemId, resourceKind: resource.resourceKind, resourceId: resource.resourceId },
              side.other,
              today,
            );
        if (people > 0 || bothInSuggestion) {
          draft.sodConflicts.push({
            ruleId: side.rule.id,
            ruleName: side.rule.name,
            severity: side.rule.severity,
            resourceId: resource.resourceId,
            people,
          });
        }
      }
    }
    draft.blockedReason =
      draft.sodConflicts.length > 0 ? 'sod_conflict' : draft.privileged ? 'privileged' : null;
  }

  return { suggestions: ranked, suppressed, population: populationRow?.n ?? 0 };
}

// ---- reading ------------------------------------------------------------------------

/** The columns of a stored suggestion this module reads back. */
interface SuggestionRow {
  kind: string;
  conditionKey: string;
  condition: Prisma.JsonValue;
  resources: Prisma.JsonValue;
}

/** A stored suggestion with today's dismissals taken out of it. */
export function visibleResources(
  suggestion: Pick<SuggestionRow, 'resources'>,
  dismissed: ReadonlySet<string>,
): SuggestionResource[] {
  return (suggestion.resources as unknown as SuggestionResource[]).filter((r) => !dismissed.has(r.key));
}

/** The console's page: settings, the newest run, and the newest complete run's suggestions. */
export async function roleMiningOverview(tx: TenantClient) {
  const settings = await roleMiningSettings(tx);
  const latestRun = await tx.roleMiningRun.findFirst({ orderBy: { createdAt: 'desc' } });
  const run =
    latestRun?.status === 'complete'
      ? latestRun
      : await tx.roleMiningRun.findFirst({ where: { status: 'complete' }, orderBy: { createdAt: 'desc' } });
  const dismissed = new Set((await tx.roleMiningDismissal.findMany({ select: { key: true } })).map((d) => d.key));
  const rows =
    run === null
      ? []
      : await tx.roleMiningSuggestion.findMany({ where: { runId: run.id }, orderBy: { rank: 'asc' } });
  const suggestions = rows
    .map((row) => ({ ...row, resources: visibleResources(row, dismissed) }))
    .filter((row) => row.resources.length > 0);
  return { settings, latestRun, run, suggestions };
}

async function suggestionOrThrow(tx: TenantClient, id: string) {
  const row = await tx.roleMiningSuggestion.findUnique({ where: { id }, include: { run: true } });
  if (row === null) throw new RoleMiningRefusedError('not_found', 'Suggestion not found.');
  return row;
}

function cohortOf(row: SuggestionRow): Cohort {
  if (row.kind === 'appAssignment') {
    const c = row.condition as { orgUnitId: string; orgUnitName: string };
    return { type: 'orgUnit', orgUnitId: c.orgUnitId, orgUnitName: c.orgUnitName };
  }
  const terms = row.conditionKey.split('&').map((part, index) => {
    const at = part.indexOf('=');
    const leaf = (row.condition as { all: { value: string }[] }).all[index]!;
    return {
      field: part.slice(0, at) as MiningContractField,
      normalized: part.slice(at + 1),
      value: leaf.value,
    };
  });
  return { type: 'contract', terms };
}

export interface SuggestionPerson {
  personId: string;
  displayName: string;
  /** Per resource id: how they hold it, 'unknown', or null when they lack it. */
  holds: Record<string, HoldingVia | 'unknown' | null>;
}

/**
 * The people a suggestion describes, today, against the run's snapshot.
 * `show: 'gain'` lists only those lacking at least one of its resources.
 */
export async function suggestionPeople(
  tx: TenantClient,
  suggestionId: string,
  options: { show: 'gain' | 'all'; limit?: number; now?: Date },
): Promise<{ total: number; people: SuggestionPerson[] }> {
  const row = await suggestionOrThrow(tx, suggestionId);
  const tenantId = await currentTenant(tx);
  const today = dateOnly(options.now ?? new Date());
  const limit = Math.min(options.limit ?? 100, 500);
  const resources = row.resources as unknown as SuggestionResource[];
  const snapshotId = row.run.snapshotId;
  if (snapshotId === null) return { total: 0, people: [] };

  const members = cohortMembersSql(tenantId, cohortOf(row), today);
  const wanted = triples(
    resources.map((r) => ({ systemId: row.systemId, resourceKind: r.resourceKind, resourceId: r.resourceId })),
  );
  const lacking = Prisma.sql`EXISTS (
      SELECT 1 FROM (VALUES ${wanted}) AS w(system_id, resource_kind, resource_id)
      WHERE NOT EXISTS (
        SELECT 1 FROM "Holding" hd
        WHERE hd."tenantId" = ${tenantId}::uuid AND hd."snapshotId" = ${snapshotId}::uuid
          AND hd."personId" = co.person_id AND hd."systemId" = w.system_id
          AND hd."resourceKind" = w.resource_kind AND hd."resourceId" = w.resource_id))`;
  const filter = options.show === 'gain' ? lacking : Prisma.sql`TRUE`;

  const [count] = await tx.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM (${members}) co WHERE ${filter}`;
  const page = await tx.$queryRaw<{ person_id: string; given: string; family: string }[]>`
    SELECT co.person_id, p."givenName" AS given, p."familyName" AS family
    FROM (${members}) co JOIN "Person" p ON p.id = co.person_id
    WHERE ${filter}
    ORDER BY p."familyName", p."givenName", co.person_id
    LIMIT ${limit}::int`;

  const ids = page.map((p) => p.person_id);
  const holdings =
    ids.length === 0
      ? []
      : await tx.holding.findMany({
          where: {
            snapshotId,
            personId: { in: ids },
            systemId: row.systemId,
            OR: resources.map((r) => ({ resourceKind: r.resourceKind, resourceId: r.resourceId })),
          },
          select: { personId: true, resourceId: true, state: true, attributions: { select: { kind: true, detail: true } } },
        });
  const viaOf = (h: (typeof holdings)[number]): HoldingVia | 'unknown' => {
    if (h.state !== 'held') return 'unknown';
    const kinds = h.attributions;
    const has = (pred: (a: (typeof kinds)[number]) => boolean) => kinds.some(pred);
    if (
      has(
        (a) =>
          (a.kind === 'business_rule' && (a.detail as Record<string, unknown>)['ruleEnabled'] === true) ||
          a.kind === 'group_inheritance' ||
          a.kind === 'org_unit_inheritance',
      )
    )
      return 'rule';
    if (has((a) => ['request', 'delegated_admin', 'auto_granted'].includes(a.kind))) return 'request';
    if (has((a) => a.kind === 'direct_assignment' || a.kind === 'manual')) return 'direct';
    if (has((a) => a.kind === 'directory_source')) return 'source';
    return 'unexplained';
  };
  const byPerson = new Map<string, Record<string, HoldingVia | 'unknown' | null>>();
  for (const h of holdings) {
    const entry = byPerson.get(h.personId!) ?? {};
    entry[h.resourceId] = viaOf(h);
    byPerson.set(h.personId!, entry);
  }

  return {
    total: count?.n ?? 0,
    people: page.map((p) => ({
      personId: p.person_id,
      displayName: `${p.given} ${p.family}`.trim(),
      holds: Object.fromEntries(
        resources.map((r) => [r.resourceId, byPerson.get(p.person_id)?.[r.resourceId] ?? null]),
      ),
    })),
  };
}

// ---- acting on a suggestion ---------------------------------------------------------

export type RoleMiningPrefill =
  | {
      kind: 'businessRule';
      targetSystemId: string;
      name: string;
      condition: unknown;
      entitlementIds: string[];
      grantsAccount: boolean;
    }
  | { kind: 'groupRule'; groupId: string; condition: unknown }
  | { kind: 'appAssignment'; applicationId: string; orgUnitId: string; orgUnitName: string };

/** The permission the editor a suggestion opens needs. */
export function permissionForSuggestionKind(kind: string): 'provision.manage' | 'directory.write' | 'access.manage' {
  return kind === 'businessRule' ? 'provision.manage' : kind === 'groupRule' ? 'directory.write' : 'access.manage';
}

/**
 * What the editor is opened with, and an audit event saying so. Refused for a
 * suggestion flagged for segregation of duties or a privileged resource:
 * those are written by hand.
 */
export async function openSuggestion(
  tx: TenantClient,
  suggestionId: string,
  actorUserId: string | null,
): Promise<RoleMiningPrefill> {
  const row = await suggestionOrThrow(tx, suggestionId);
  if (row.blockedReason !== null) {
    throw new RoleMiningRefusedError(
      'blocked',
      row.blockedReason === 'sod_conflict'
        ? 'Not offered: this rule would break a segregation-of-duties rule. Write it by hand if it is still wanted.'
        : 'Not offered: this rule grants a privileged resource. Write it by hand if it is still wanted.',
    );
  }
  const dismissed = new Set((await tx.roleMiningDismissal.findMany({ select: { key: true } })).map((d) => d.key));
  const resources = visibleResources(row, dismissed);
  if (resources.length === 0) {
    throw new RoleMiningRefusedError('dismissed', 'Suggestion was dismissed.');
  }

  let prefill: RoleMiningPrefill;
  if (row.kind === 'businessRule') {
    const condition = row.condition as { all: { value: string }[] };
    if (!conditionSchema.safeParse(condition).success) {
      throw new RoleMiningRefusedError('invalid_condition', 'Suggestion has a condition the rule editor refuses.');
    }
    prefill = {
      kind: 'businessRule',
      targetSystemId: row.systemId,
      name: condition.all.map((leaf) => leaf.value).join(' / ').slice(0, 200),
      condition,
      entitlementIds: resources.map((r) => r.resourceId),
      grantsAccount: true,
    };
  } else if (row.kind === 'groupRule') {
    prefill = { kind: 'groupRule', groupId: resources[0]!.resourceId, condition: row.condition };
  } else {
    const c = row.condition as { orgUnitId: string; orgUnitName: string };
    prefill = {
      kind: 'appAssignment',
      applicationId: resources[0]!.resourceId,
      orgUnitId: c.orgUnitId,
      orgUnitName: c.orgUnitName,
    };
  }

  await recordEvent(tx, {
    actorUserId,
    action: 'govern.role_mining.suggestion_open',
    targetType: 'RoleMiningSuggestion',
    targetId: row.id,
    outcome: 'success',
    sourceIp: null,
    payload: {
      kind: row.kind,
      systemId: row.systemId,
      conditionKey: row.conditionKey,
      resources: resources.map((r) => ({ resourceKind: r.resourceKind, resourceId: r.resourceId, name: r.resourceName })),
    },
  });
  return prefill;
}

/** "Do not suggest this again", for every resource of the suggestion still showing. */
export async function dismissSuggestion(
  tx: TenantClient,
  suggestionId: string,
  input: { actorUserId: string | null; reason: string },
): Promise<{ dismissed: number }> {
  const row = await suggestionOrThrow(tx, suggestionId);
  const tenantId = await currentTenant(tx);
  const reason = input.reason.trim();
  const resources = row.resources as unknown as SuggestionResource[];
  const existing = new Set(
    (
      await tx.roleMiningDismissal.findMany({
        where: { key: { in: resources.map((r) => r.key) } },
        select: { key: true },
      })
    ).map((d) => d.key),
  );
  const fresh = resources.filter((r) => !existing.has(r.key));
  if (fresh.length === 0) return { dismissed: 0 };
  await tx.roleMiningDismissal.createMany({
    data: fresh.map((r) => ({
      tenantId,
      key: r.key,
      kind: row.kind,
      systemId: row.systemId,
      conditionKey: row.conditionKey,
      condition: row.condition as Prisma.InputJsonValue,
      resourceKind: r.resourceKind,
      resourceId: r.resourceId,
      resourceName: r.resourceName,
      reason,
      dismissedByUserId: input.actorUserId,
    })),
    skipDuplicates: true,
  });
  await recordEvent(tx, {
    actorUserId: input.actorUserId,
    action: 'govern.role_mining.suggestion_dismiss',
    targetType: 'RoleMiningSuggestion',
    targetId: row.id,
    outcome: 'success',
    sourceIp: null,
    payload: {
      kind: row.kind,
      systemId: row.systemId,
      conditionKey: row.conditionKey,
      reason,
      resources: fresh.map((r) => ({ resourceKind: r.resourceKind, resourceId: r.resourceId, name: r.resourceName })),
    },
  });
  return { dismissed: fresh.length };
}

/** Takes a dismissal back: the next run may suggest it again. */
export async function restoreDismissal(
  tx: TenantClient,
  dismissalId: string,
  actorUserId: string | null,
): Promise<void> {
  const row = await tx.roleMiningDismissal.findUnique({ where: { id: dismissalId } });
  if (row === null) throw new RoleMiningRefusedError('not_found', 'Dismissal not found.');
  await tx.roleMiningDismissal.delete({ where: { id: row.id } });
  await recordEvent(tx, {
    actorUserId,
    action: 'govern.role_mining.dismissal_restore',
    targetType: 'RoleMiningDismissal',
    targetId: row.id,
    outcome: 'success',
    sourceIp: null,
    payload: {
      kind: row.kind,
      systemId: row.systemId,
      conditionKey: row.conditionKey,
      resourceKind: row.resourceKind,
      resourceId: row.resourceId,
      reason: row.reason,
    },
  });
}
