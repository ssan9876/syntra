import { Prisma, withTenant } from '@syntra/db';
import {
  correlationKeyPolicyFor,
  observedEnabled,
  targetConnectorForRelease,
  first,
  isEnabled,
  isConnectorCapability,
  type ConnectorReleaseCatalog,
  type DiscoveredEntitlement,
  type TargetConnector,
} from '@syntra/connectors';
import { currentTenant } from '../tenant-context.js';
import { recordEvent } from '../audit/audit-service.js';
import { storableCause } from '../storable-text.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { resolveInFlightActions, valuesOf } from './apply.js';
import { observedCorrelationKey } from './observed-key.js';
import { desiredState } from './desired.js';
import { evaluateProvisionGuard, type GuardVerdict } from './guard.js';
import { loadRevocationOrders } from '../govern/revocation-service.js';
import { sodImpact, type PersonHolding } from '../govern/sod.js';
import { loadSodFactsIfEvaluable } from '../govern/sod-service.js';
import { planActions } from './plan.js';
import {
  grantExpiryMessage,
  grantExpiryRemovals,
  grantKey,
  loadLatestGrants,
} from './grant-expiry.js';
import { baseDnOf, syncMirroredContainers } from './org-unit-mirror.js';
import { reconcile, unprocessableScope } from './reconcile.js';
import { conditionSchema } from './condition.js';
import { leftOutPersonIds } from './exclusion-service.js';
import { grantedEntitlementsFor, remitFor } from './entitlement-service.js';
import { targetWithCredential } from './target-service.js';
import { adapterWriteContext, summariseRefusals } from './adapter-rollout.js';
import {
  READ_CHECKPOINT_EVERY,
  RunCancelledSignal,
  cancellationRequested,
  finishWithCancellationCheck,
  honouredCancellation,
  noActiveRequest,
} from '../jobs/cancellation.js';
import {
  abandonProposedActions,
  cancellableRuns,
  honourProvisionCancellation,
} from './run-cancellation.js';
import type {
  ContractFacts,
  DesiredState,
  DraftDriftFinding,
  GrantFacts,
  KnownAccount,
  PersonFacts,
  RuleFacts,
  SyntraUserFacts,
  TargetObject,
} from './types.js';
import { assertTargetDomainsVerified, verifiedEmailDomains } from '../tenant/email-domains.js';

const MS_PER_DAY = 86_400_000;

/**
 * What a processing restriction withholds for the restricted person: every
 * action that writes their data to a target or widens their access, and the
 * delete, which erases data a restriction exists to keep. Disable, archive,
 * revoke and deactivate are absent on purpose -- a restriction never keeps
 * access alive.
 */
export const RESTRICTION_WITHHELD_ACTIONS: ReadonlySet<string> = new Set([
  'create_account',
  'update_account',
  'enable_account',
  'rename_account',
  'grant_entitlement',
  'reactivate_syntra_user',
  'delete_account',
]);

/**
 * Another run for this target is already non-terminal and won the race.
 *
 * The partial unique index makes two concurrent starts a database refusal
 * rather than an application race, which is right — but nothing handled the
 * resulting `P2002`, so it surfaced as an opaque Prisma error, the job failed,
 * and the scheduler recorded nothing. This is what turns it into the loud skip
 * Ruling P4 already defines.
 */
export class ProvisionRunInFlightError extends Error {
  constructor(readonly targetSystemId: string) {
    super(
      `Skipped: another run for target ${targetSystemId} is already in progress.`,
    );
    this.name = 'ProvisionRunInFlightError';
  }
}

/**
 * The four statuses `provision_run_one_non_terminal` covers, verbatim.
 *
 * Written out rather than derived, and it must stay identical to the migration:
 * a status the index constrains and this list omits is a run nothing ever
 * adopts, which bricks the target on the first crash in that state.
 */
const NON_TERMINAL = ['running', 'previewed', 'blocked', 'applying'] as const;

/**
 * A JSON rendering with sorted keys, so two objects that say the same thing
 * compare equal.
 *
 * Needed because a `Json` column round-trips through PostgreSQL `jsonb`, which
 * does not preserve key order — it sorts by key length then bytewise. A plain
 * `JSON.stringify` comparison between a freshly built detail object and the
 * one read back therefore differs on almost every run, and the "write only
 * what changed" narrowing that keeps phase 7 inside its transaction budget
 * degrades to writing everything.
 */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
    .join(',')}}`;
}

/**
 * Adopts every run a dead process left non-terminal, then starts a new one.
 *
 * **A run left behind must be adopted, not stepped over.** The partial unique
 * index `provision_run_one_non_terminal` refuses a second non-terminal run for
 * a target, and it covers all four of `running`, `previewed`, `blocked` and
 * `applying`. Demoting only `previewed` and `blocked` leaves a run stuck in
 * `running` (the process died in phases 2 to 6) or `applying` (it died
 * mid-apply) permanently in place, and every subsequent run for that target
 * throws on the create. Forever. One crash bricks the target.
 *
 * The three cases are adopted differently because they mean different things:
 *
 * - `previewed` / `blocked`: a plan nobody applied. Superseded — its
 *   still-proposed actions are marked so, because two overlapping plans
 *   against one target can interleave a revocation from the older behind a
 *   grant from the newer, producing a state neither plan described and nobody
 *   approved.
 * - `running`: a preview that never finished. It wrote no plan, so it is
 *   simply failed.
 * - `applying`: writes may have landed at the target. Its `in_flight` actions
 *   are resolved **against the target, outside any transaction** before
 *   anything else happens, and the run is then `partially_applied` — an honest
 *   terminal state and not a claim that it finished.
 */
async function adoptStaleRunsAndStart(
  tenantId: string,
  targetSystemId: string,
  resolveInFlight: (targetSystemId: string) => Promise<number>,
  receiptId?: string,
): Promise<{ id: string }> {
  const stale = await withTenant(tenantId, async (tx) => {
    const runs = await tx.provisionRun.findMany({
      where: { targetSystemId, status: { in: [...NON_TERMINAL] } },
      select: { id: true, status: true, requiresConfirmation: true },
    });

    // A preview somebody had asked to stop, left behind by a dead process,
    // is cancelled rather than failed: the request is what the run's history
    // should answer to, and it was satisfied — the preview wrote no plan.
    await tx.provisionRun.updateMany({
      where: { targetSystemId, status: 'running', cancelState: 'requested' },
      data: honouredCancellation(),
    });

    // SUPERSESSION of a plan nobody applied, one run at a time so each is
    // recorded as what it was. Its unapplied actions are marked superseded
    // (the new plan re-proposes whatever is still desired), the revocation
    // orders they carried are re-opened -- phase 7 reads only `open` orders,
    // so one left `planned` by a discarded plan would never be carried out --
    // and an audit event says which run was stepped over and why. Nothing is
    // written to the target: a superseded plan was never applied.
    //
    // The status stays `failed` with the `superseded by a later run` error,
    // which is how every reader (the runs list, the run page) already
    // recognises a supersession.
    //
    // A `blocked` run superseded here cannot be a guard bypass: the guard is
    // evaluated afresh on the new plan against baselines only an APPLIED run
    // moves (`lastAppliedRunAt`, the last applied run's population), so a plan
    // still over a threshold is held again. Callers that must not replace a
    // question put to a person -- the schedule, a person's receipt -- check
    // for a confirmable hold before they get here.
    for (const stale of runs.filter((r) => r.status === 'previewed' || r.status === 'blocked')) {
      const { count } = await tx.provisionRun.updateMany({
        where: { id: stale.id, status: stale.status },
        data: {
          status: 'failed',
          error: 'superseded by a later run',
          finishedAt: new Date(),
        },
      });
      if (count === 0) continue;
      const notAttempted = await abandonProposedActions(
        tx,
        stale.id,
        'not attempted: superseded by a later run',
      );
      await recordEvent(tx, {
        actorUserId: null,
        action: 'provision.run.superseded',
        targetType: 'ProvisionRun',
        targetId: stale.id,
        outcome: 'success',
        sourceIp: null,
        payload: {
          targetSystemId,
          previousStatus: stale.status,
          requiresConfirmation: stale.requiresConfirmation,
          notAttempted,
          ...(receiptId === undefined ? {} : { receiptId }),
        },
      });
    }
    // Anything still proposed on an OLDER, already-terminal run (an apply
    // that ran only a selection leaves the rest proposed) is superseded too.
    await tx.provisionAction.updateMany({
      where: { status: 'proposed', run: { targetSystemId } },
      data: { status: 'superseded' },
    });
    await tx.provisionRun.updateMany({
      where: { targetSystemId, status: 'running' },
      data: {
        status: 'failed',
        error: 'Interrupted: the process running it did not finish. A later run replaced it.',
        finishedAt: new Date(),
      },
    });

    return runs.filter((r) => r.status === 'applying');
  });

  // Outside any transaction: this reads the target. An action found in_flight
  // is in an UNKNOWN state, not a failed one, and it has to be asked about
  // before anything new is planned.
  if (stale.length > 0) {
    await resolveInFlight(targetSystemId);
    await withTenant(tenantId, async (tx) => {
      // An interrupted apply that had been asked to stop HAS stopped, and
      // nothing will resume it: the request is honoured, with the same
      // explanation on the run. Its in-flight actions were resolved above, so
      // what it applied is recorded either way.
      await tx.provisionRun.updateMany({
        where: { id: { in: stale.map((r) => r.id) }, cancelState: 'requested' },
        data: {
          ...honouredCancellation(),
          error: 'Interrupted mid-apply. A later run took it over.',
        },
      });
      await tx.provisionRun.updateMany({
        where: { id: { in: stale.map((r) => r.id) }, status: 'applying' },
        data: {
          status: 'partially_applied',
          error: 'Interrupted mid-apply. A later run took it over.',
          finishedAt: new Date(),
        },
      });
    });
  }

  try {
    return await withTenant(tenantId, async (tx) => {
      const bound = await currentTenant(tx);
      const run = await tx.provisionRun.create({
        // `lastProgressAt` alongside `startedAt`, and they are not the same
        // question. `startedAt` is when this plan was computed and never
        // moves; `lastProgressAt` is when the run last showed a sign of life,
        // which the apply restamps on its phase transition and while it works.
        // The staleness check reads the second one.
        data: {
          tenantId: bound,
          targetSystemId,
          status: 'running',
          lastProgressAt: new Date(),
        },
      });
      if (receiptId) {
        await tx.personProvisionReceipt.update({ where: { id: receiptId }, data: {
          runId: run.id, runIds: { push: run.id },
        } });
      }
      return run;
    });
  } catch (cause) {
    // P2002 on `provision_run_one_non_terminal`: another process created a run
    // for this target between the adoption above and this create. The database
    // refused it, which is the correct outcome — this converts it into
    // something the scheduler can record rather than an opaque 500.
    if (
      typeof cause === 'object' &&
      cause !== null &&
      (cause as { code?: string }).code === 'P2002'
    ) {
      throw new ProvisionRunInFlightError(targetSystemId);
    }
    throw cause;
  }
}

/**
 * How many single-row writes one short transaction may carry.
 *
 * The two loops below are DATA-BOUND: their length follows the size of the
 * directory and of what changed in it, not any constant in this file. Inside
 * `withTenant`'s 5000 ms that is the defect this package has now shipped seven
 * times — the transaction aborts with P2028, and the retry runs the same
 * statements against the same directory, so the failure is permanent rather
 * than transient. Chunking makes the BUDGET the bound instead of the
 * directory: a batch is a fixed number of round trips whatever the run found.
 *
 * Two hundred small updates against a local PostgreSQL is a small fraction of
 * the budget, and the cost of a batch that is too small is only more
 * transactions.
 */
const WRITE_BATCH = 200;

/**
 * Drift, in short transactions rather than one.
 *
 * The bounded part is unchanged and still three statements: read what is
 * there, insert what is not, stamp every fingerprint this run saw. The
 * per-finding detail update is what moves — its old docstring claimed the
 * count "on a run that saw the same problems as the last one is none", which
 * is true of a settled directory and false of the two runs that matter: a mass
 * flip, where every existing finding's detail changes at once, and any run
 * after a container or rule change. A bound that holds only when nothing has
 * happened is not a bound.
 *
 * `lastSeenAt` is stamped for every fingerprint before any detail is written,
 * so a run that gives out partway through the detail pass still leaves the
 * dashboard able to age findings out; `firstSeenAt` is never touched, because
 * it is the answer to "how long has this been wrong".
 */
async function writeDriftFindings(
  tenantId: string,
  targetSystemId: string,
  runId: string,
  findings: DraftDriftFinding[],
): Promise<void> {
  if (findings.length === 0) return;
  const seenAt = new Date();
  const fingerprints = findings.map((f) => f.fingerprint);

  const { bound, existingByFingerprint } = await withTenant(tenantId, async (tx) => {
    const boundTenant = await currentTenant(tx);
    const existing = await tx.driftFinding.findMany({
      where: { targetSystemId, fingerprint: { in: fingerprints } },
      select: { fingerprint: true, subjectAnchor: true, detail: true },
    });
    const byFingerprint = new Map(existing.map((e) => [e.fingerprint, e]));

    const fresh = findings.filter((f) => !byFingerprint.has(f.fingerprint));
    if (fresh.length > 0) {
      await tx.driftFinding.createMany({
        data: fresh.map((finding) => ({
          tenantId: boundTenant,
          targetSystemId,
          runId,
          accountId: finding.accountId,
          entitlementId: finding.entitlementId,
          subjectAnchor: finding.subjectAnchor,
          kind: finding.kind,
          detail: finding.detail as never,
          fingerprint: finding.fingerprint,
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
        })),
        // A concurrent run may have inserted the same fingerprint between the
        // read above and this write. The row exists and says the same thing;
        // the sweep below stamps it.
        skipDuplicates: true,
      });
    }

    // Every finding this run saw is stamped, new or not, so `lastSeenAt` means
    // "still true as of this run" and the dashboard can age findings out.
    await tx.driftFinding.updateMany({
      where: { targetSystemId, fingerprint: { in: fingerprints } },
      data: { runId, lastSeenAt: seenAt },
    });

    return { bound: boundTenant, existingByFingerprint: byFingerprint };
  });

  // Only the rows whose detail genuinely changed, and only ever
  // WRITE_BATCH of them per transaction.
  const stale = findings.filter((finding) => {
    const before = existingByFingerprint.get(finding.fingerprint);
    if (before === undefined) return false;
    return (
      before.subjectAnchor !== finding.subjectAnchor ||
      stableJson(before.detail) !== stableJson(finding.detail)
    );
  });

  for (let from = 0; from < stale.length; from += WRITE_BATCH) {
    const batch = stale.slice(from, from + WRITE_BATCH);
    await withTenant(tenantId, async (tx) => {
      for (const finding of batch) {
        await tx.driftFinding.update({
          where: {
            tenantId_targetSystemId_fingerprint: {
              tenantId: bound,
              targetSystemId,
              fingerprint: finding.fingerprint,
            },
          },
          data: {
            subjectAnchor: finding.subjectAnchor,
            detail: finding.detail as never,
          },
        });
      }
    });
  }
}

/**
 * The holder count is the TARGET's, per spec section 11, so the second guard
 * axis has a denominator on a run that has applied nothing yet.
 *
 * Grouped by value rather than written one row at a time — one statement per
 * distinct count that changed, not one per entitlement. That grouping was
 * already here and is kept; what it was not is BOUNDED. Its docstring said the
 * statement count "on a settled directory is zero", which is true and is not a
 * bound: on a first run every count changes at once, and the number of
 * distinct counts across three hundred groups is of the order of three
 * hundred. Chunked for the same reason as the drift pass.
 */
async function writeHolderCounts(
  tenantId: string,
  targetSystemId: string,
  entitlements: { id: string; holderCount: number }[],
  holdersAtTarget: ReadonlyMap<string, number>,
): Promise<void> {
  const changedByCount = new Map<number, string[]>();
  for (const entitlement of entitlements) {
    const holders = holdersAtTarget.get(entitlement.id) ?? 0;
    if (holders === entitlement.holderCount) continue;
    const bucket = changedByCount.get(holders) ?? [];
    bucket.push(entitlement.id);
    changedByCount.set(holders, bucket);
  }
  if (changedByCount.size === 0) return;

  const groups = [...changedByCount];
  for (let from = 0; from < groups.length; from += WRITE_BATCH) {
    const batch = groups.slice(from, from + WRITE_BATCH);
    await withTenant(tenantId, async (tx) => {
      for (const [holders, ids] of batch) {
        await tx.entitlement.updateMany({
          where: { targetSystemId, id: { in: ids } },
          data: { holderCount: holders },
        });
      }
    });
  }
}

/** One account's holdings through nested groups, as stored on `TargetAccount`. */
export interface InheritedHolding {
  entitlementId: string;
  /** Names of the account's own groups that confer it. Empty when unknown. */
  via: string[];
  /** Also held as a direct membership. */
  direct: boolean;
}

/**
 * The nested holdings each account was read with, written onto its row for
 * the console. An observation of the target, like the holder counts: only
 * rows whose value changed are written, in short transactions of their own.
 * A connector that does not read nesting leaves every row untouched.
 */
async function writeInheritedHoldings(
  tenantId: string,
  accounts: { id: string; anchor: string | null; inheritedEntitlements: unknown }[],
  objects: readonly TargetObject[],
): Promise<void> {
  const objectByAnchor = new Map(objects.map((o) => [o.anchor, o]));
  const changed: { id: string; value: InheritedHolding[] | null }[] = [];
  for (const account of accounts) {
    if (account.anchor === null) continue;
    const object = objectByAnchor.get(account.anchor);
    if (object === undefined || object.inheritedEntitlements === undefined || !object.readComplete) {
      continue;
    }
    const direct = new Set(object.entitlementIds);
    const value: InheritedHolding[] = [...object.inheritedEntitlements]
      .map(([entitlementId, via]) => ({ entitlementId, via: [...via], direct: direct.has(entitlementId) }))
      .sort((a, b) => a.entitlementId.localeCompare(b.entitlementId));
    const next = value.length === 0 ? null : value;
    if (JSON.stringify(next) === JSON.stringify(account.inheritedEntitlements ?? null)) continue;
    changed.push({ id: account.id, value: next });
  }
  for (let from = 0; from < changed.length; from += WRITE_BATCH) {
    const batch = changed.slice(from, from + WRITE_BATCH);
    await withTenant(tenantId, async (tx) => {
      for (const row of batch) {
        await tx.targetAccount.update({
          where: { id: row.id },
          data: { inheritedEntitlements: row.value === null ? Prisma.DbNull : (row.value as never) },
        });
      }
    });
  }
}

export interface PreviewProvisionRunOptions {
  /** Internal durable person request; correlation is committed with run creation. */
  receiptId?: string;
  now?: Date;
  connector?: TargetConnector<never>;
  /** Task 14 supplies `resolveInFlightActions` here. */
  resolveInFlight?: (targetSystemId: string) => Promise<number>;
  /** The connector lifecycle catalog; the shipped one unless a test supplies another. */
  releaseCatalog?: ConnectorReleaseCatalog;
}

export interface ProvisionRunSummary {
  id: string;
  status: string;
  requiresConfirmation: boolean;
  blockedReason: string | null;
}

/**
 * Computes the whole plan, writes it down, and stops. Applying it is a
 * separate, explicit step (Task 14) — **including for a target with
 * `autoApply` set**: nothing here writes to the target, and the guard's
 * verdict is recorded on the run rather than acted on.
 *
 * **No `tx` handle crosses a phase boundary, and nothing that touches the
 * network is inside one.** `withTenant` is `prisma.$transaction(fn)` under
 * Prisma's 5000 ms default, and a whole directory read once sat inside one,
 * which made that subsystem unable to work against a real directory.
 *
 * 1. **Adopt** whatever the last process left behind, then create the run row,
 *    so there is something to mark `failed` however the rest gives out. Short
 *    transactions with the in-flight resolution (phase 3) between them.
 * 2. Read configuration and credentials. One short transaction; returns plain
 *    data, deliberately not a `tx`.
 * 3. Resolving `in_flight` actions from a crashed run happens inside phase 1's
 *    adoption, not after it — the create is what throws, so anything after it
 *    is unreachable on exactly the run that needed it.
 * 4. Read the target: accounts, containers and the entitlement catalog, and
 *    probe each in-remit group's membership. Network. No transaction, and
 *    holding no database connection while it runs.
 * 5. Snapshot the database side in one short transaction.
 * 6. Evaluate, reconcile, plan and guard. Pure. No transaction, no I/O.
 * 7. Write every account reservation, action, exception and the run's terminal
 *    status **in one transaction**, so that a run which fails partway writes no
 *    plan at all. Everything in it is a `createMany` or a single update: the
 *    statement count follows the plan's SHAPE, never the directory's size.
 *
 *    The two writes whose length follows the data — the drift findings and the
 *    entitlement holder counts — are phase 7a, immediately before it, in short
 *    chunked transactions of their own. They are observations of the target
 *    rather than parts of the plan, so nothing in phase 7 depends on them;
 *    they run first so that a run which cannot record what it saw writes no
 *    plan either, which is the failure rule phase 7 already has.
 */
export async function previewProvisionRun(
  tenantId: string,
  provider: MasterKeyProvider,
  targetSystemId: string,
  options: PreviewProvisionRunOptions = {},
): Promise<ProvisionRunSummary> {
  const now = options.now ?? new Date();
  // Called inside `adoptStaleRunsAndStart`, before a new run is created and
  // outside any transaction. An action left `in_flight` by a dead process is
  // in an UNKNOWN state — not a failed one — and it has to be asked about
  // against the target before anything new is planned. The option remains a
  // seam so a test can observe or stub it; the default is the real function.
  const resolveInFlight =
    options.resolveInFlight ??
    ((id: string) =>
      resolveInFlightActions(tenantId, provider, id, {
        ...(options.connector === undefined ? {} : { connector: options.connector }),
      }));

  // Phase 1, and phase 3 inside it.
  const run = await adoptStaleRunsAndStart(tenantId, targetSystemId, resolveInFlight, options.receiptId);

  /**
   * A checkpoint: stop here if somebody asked. Throws to the catch below,
   * which records `cancelled`. Placed between the target reads and before
   * anything is written, so a cancelled preview writes no plan — the same
   * rule a failed one follows.
   */
  const checkpoint = async () => {
    const asked = await withTenant(tenantId, (tx) =>
      cancellationRequested(cancellableRuns(tx), run.id),
    );
    if (asked) throw new RunCancelledSignal(run.id);
  };

  try {
    // Phase 2.
    const prepared = await withTenant(tenantId, async (tx) => {
      const target = await tx.targetSystem.findUniqueOrThrow({
        where: { id: targetSystemId },
      });
      const config = await targetWithCredential(tx, provider, targetSystemId);
      if (!config) throw new Error(`Target "${target.name}" has no configuration or credential.`);
      const profile = await tx.accountProfile.findFirst({ where: { targetSystemId } });
      if (!profile) throw new Error(`Target "${target.name}" has no account profile. Add one before running.`);
      // The remit is read here rather than in phase 5 because phase 4 needs
      // it: only groups a business rule names are worth probing for a
      // truncated membership, and probing every group in a domain would be an
      // arbitrary number of extra round trips.
      const remit = await remitFor(tx, targetSystemId);
      // Separate from the remit, and NOT unioned into it. See the docstring
      // on `grantedEntitlementsFor`: the remit is tenant-wide and one
      // person's approved request must not reclassify everybody else's
      // holdings. This set has exactly one consumer here -- the probe below.
      const grantedEntitlements = await grantedEntitlementsFor(tx, targetSystemId);
      const entitlementRows = await tx.entitlement.findMany({
        where: { targetSystemId },
        select: {
          id: true,
          externalId: true,
          dn: true,
          displayName: true,
          manageable: true,
          unmanageableReason: true,
          writeRefusal: true,
        },
      });
      return { target, config, profile, remit, grantedEntitlements, entitlementRows };
    });

    /**
     * The adapter release this plan is computed for, and what it may write.
     *
     * Resolved from the target's rollout selection BEFORE anything is read,
     * so the reads, the plan and the capability verdicts all come from the
     * same release -- and the release is written onto the run, so an apply
     * after a canary promotion or a rollback can tell the plan is stale. A
     * pin this build cannot resolve throws here and the run fails naming it.
     */
    const adapter = adapterWriteContext(prepared.target, {
      now,
      ...(options.releaseCatalog === undefined ? {} : { catalog: options.releaseCatalog }),
    });

    const connector = (options.connector ??
      targetConnectorForRelease(
        prepared.target.type,
        adapter.release.adapterVersion,
      )) as unknown as TargetConnector<unknown>;

    // Phase 4. The slow, network-bound part, holding no database connection.
    const config = prepared.config;
    const externalIdToEntitlementId = new Map(
      prepared.entitlementRows.map((r) => [r.externalId, r.id]),
    );

    // The live catalog, read now rather than trusted from the last refresh.
    const catalog: DiscoveredEntitlement[] = [];
    for await (const entitlement of connector.listEntitlements(config)) {
      catalog.push(entitlement);
    }
    await checkpoint();

    /**
     * DN (lowercased) to Syntra entitlement id.
     *
     * This map is the whole reason `DiscoveredEntitlement` carries a `dn`.
     * Active Directory reports a user's group membership in `memberOf` as a
     * list of DISTINGUISHED NAMES; `Entitlement.externalId` is the group's
     * objectGUID. Keying this on externalId means every lookup misses, every
     * account reads as holding nothing, every managed holding becomes
     * permanent `missing_grant` drift, the planner re-proposes grants for the
     * entire population forever, and the revocation guard's global axis has a
     * denominator of zero. No test catches it if the fake emits `memberOf`
     * keyed the way the consumer wants to read it (Ruling P8).
     *
     * The stored `dn` from the last catalog refresh is seeded first and the
     * live read overwrites it, so a group the catalog read did not return is
     * still resolvable from the last DN Syntra saw.
     */
    const dnToEntitlementId = new Map<string, string>();
    for (const row of prepared.entitlementRows) {
      if (row.dn !== null) dnToEntitlementId.set(row.dn.toLowerCase(), row.id);
    }
    for (const entitlement of catalog) {
      const id = externalIdToEntitlementId.get(entitlement.externalId);
      if (id !== undefined) dnToEntitlementId.set(entitlement.dn.toLowerCase(), id);
    }

    /**
     * What may be written, per entitlement: the live catalog's word, or the
     * stored row's for a group this read did not return.
     *
     * `unwritable` is membership the target decides (a dynamic rule, an
     * on-premises sync, Exchange): a grant or revoke is recorded `skipped`,
     * "cannot be granted here", and never fails the run. `writeRefused` is
     * a write the connection lacks a permission for (an Entra role-assignable
     * group without RoleManagement.ReadWrite.Directory): recorded `refused`,
     * because granting the permission fixes it.
     */
    const writeFacts = new Map(
      prepared.entitlementRows.map((row) => [
        row.id,
        {
          manageable: row.manageable,
          reason: row.unmanageableReason,
          writeRefusal: row.writeRefusal,
        },
      ]),
    );
    const groupNameByDn = new Map<string, string>();
    for (const row of prepared.entitlementRows) {
      if (row.dn !== null) groupNameByDn.set(row.dn.toLowerCase(), row.displayName);
    }
    for (const entitlement of catalog) {
      groupNameByDn.set(entitlement.dn.toLowerCase(), entitlement.displayName);
      const id = externalIdToEntitlementId.get(entitlement.externalId);
      if (id === undefined) continue;
      writeFacts.set(id, {
        manageable: entitlement.manageable ?? true,
        reason: entitlement.unmanageableReason ?? null,
        writeRefusal: entitlement.writeRefusal ?? null,
      });
    }
    const unwritableMembership = new Set(
      [...writeFacts].filter(([, facts]) => !facts.manageable).map(([id]) => id),
    );

    /**
     * Containers, read from the target and never inferred from account DNs.
     *
     * Deriving them from the accounts the target returned makes an empty
     * container invisible, and on a first run against an empty target makes
     * every container invisible — so every person with a required account
     * becomes `container_missing`, the run proposes nothing, and the container
     * can never become visible because no account can ever be created in it
     * (Ruling P9).
     */
    //
    // Only for a target that places accounts in containers, which the
    // connector DECLARES. Entra ID and SCIM hold users in one flat collection;
    // inferring that from the empty list below instead is what used to drop
    // every person on them as `container_missing`, and it would switch the
    // check off for an Active Directory that genuinely lists nothing.
    const placesAccountsInContainers = connector.placesAccountsInContainers(config);
    const existingContainers = new Set<string>();
    if (placesAccountsInContainers) {
      for await (const container of connector.listContainers(config)) {
        existingContainers.add(container.dn.toLowerCase());
      }
    }

    /**
     * Groups whose membership could not be read in full, and groups that were
     * probed and read cleanly.
     *
     * Global Constraint 16 makes a rule naming an `unreadable` entitlement
     * unresolvable as a whole, and until this loop existed nothing anywhere
     * ever WROTE that status. A group whose ranged read fails was treated as
     * fully read with whatever came back, which is the exact fail-open Ruling
     * P1 exists to prevent, moved one level up from the connector into the run.
     *
     * Only in-remit groups are probed: a group no business rule names cannot
     * make any rule unresolvable, and probing every group in a domain would be
     * an unbounded number of round trips for nothing.
     *
     * Both sets are kept. The promotion in phase 7 runs off `readable` and
     * never off "everything that is not unreadable" — a group that dropped out
     * of the remit, or that the catalog read did not return this time, was not
     * probed at all, and promoting it to `present` on the strength of not
     * having failed a check it never took is how a rule becomes resolvable
     * against a membership nobody has ever read.
     */
    const unreadableEntitlementIds = new Set<string>();
    const readableEntitlementIds = new Set<string>();
    for (const entitlement of catalog) {
      const id = externalIdToEntitlementId.get(entitlement.externalId);
      // A group nothing manages cannot be probed usefully; a group a live
      // grant names IS managed, per account, even though it is outside the
      // tenant-wide remit. `prepared.remit` is passed to `reconcile`
      // UNCHANGED -- see the docstring on `grantedEntitlementsFor`.
      if (
        id === undefined ||
        !(prepared.remit.has(id) || prepared.grantedEntitlements.has(id))
      ) {
        continue;
      }
      try {
        await connector.readEntitlementMembers(config, entitlement.dn);
        readableEntitlementIds.add(id);
      } catch {
        unreadableEntitlementIds.add(id);
      }
    }
    await checkpoint();

    const provenanceAttribute =
      (config as { provenanceAttribute?: string }).provenanceAttribute ?? 'info';

    const objects: TargetObject[] = [];
    for await (const record of connector.read(config)) {
      /**
       * Enabled is read from the ACCOUNTDISABLE bit, never from equality with
       * 512.
       *
       * `userAccountControl === 512` is false for every account an
       * administrator has ever touched — 66048 is an ordinary enabled account
       * with a non-expiring password — so an equality test reads most of a
       * real directory as disabled, proposes `enable_account` against accounts
       * that are already enabled forever, and collapses
       * `activeAccountsAtTarget`, the disable guard's denominator, towards
       * zero. `uac.ts` names this exact spelling as the mistake it exists to
       * prevent; the fake emits a bare 512/514, so no fixture distinguishes
       * the two readings.
       *
       * An absent or unparseable value is read as NOT enabled. The connector
       * contract has no third state, and of the two available answers this is
       * the one that fails closed on the guarded axis: it shrinks
       * `activeAccountsAtTarget` towards zero, which makes a disable plan
       * refuse for want of a denominator rather than sail under an inflated
       * one. What it costs is a redundant `enable_account`, which is in the
       * additive, idempotent, deliberately unguarded class.
       */
      const uacRaw = first(record, 'userAccountControl');
      const uac = uacRaw === undefined ? Number.NaN : Number(uacRaw);
      // A target with no `userAccountControl` -- SCIM's `active`, Graph's
      // `accountEnabled`, a plain `enabled` -- is read through the same
      // three-spelling rule `readBackTarget` uses, so a connector that
      // reports `'true'` is not read as disabled for want of a bit field.
      // Absent everywhere is still NOT enabled: same fail-closed reading.
      const enabled =
        uacRaw !== undefined
          ? Number.isFinite(uac) && isEnabled(uac)
          : (observedEnabled(record) ?? false);

      objects.push({
        anchor: record.anchor,
        // The target's own name for the object, in the form a Syntra key
        // takes: `sAMAccountName` on AD, the local part of an in-domain UPN on
        // Entra, `userName` on SCIM. It reserves the name against generation
        // and is reported; it never BINDS an object to a person -- reconcile
        // matches on the anchor alone, so an unmanaged account whose name a
        // person would generate is skipped by the generator, not taken over.
        correlationKey: observedCorrelationKey(prepared.target.type, config, record),
        dn: record.dn,
        enabled,
        provenance: first(record, provenanceAttribute) ?? null,
        // Mapped from DNs, which is what memberOf contains.
        entitlementIds: valuesOf(record, 'memberOf')
          .map((dn) => dnToEntitlementId.get(dn.toLowerCase()))
          .filter((id): id is string => id !== undefined),
        // Groups held through nesting, by entitlement id, with the names of
        // the account's own groups that confer them.
        ...(record.inheritedMemberships === undefined
          ? {}
          : {
              inheritedEntitlements: new Map(
                record.inheritedMemberships.flatMap((held) => {
                  const id = dnToEntitlementId.get(held.dn.toLowerCase());
                  if (id === undefined) return [];
                  const via = held.via.map((dn) => groupNameByDn.get(dn.toLowerCase()) ?? dn);
                  return [[id, via] as const];
                }),
              ),
            }),
        readComplete: record.readFailure === undefined,
      });
      if (objects.length % READ_CHECKPOINT_EVERY === 0) await checkpoint();
    }
    await checkpoint();

    /**
     * How many accounts at the target hold each entitlement — the denominator
     * of the guard's per-entitlement axis, and the value written onto
     * `Entitlement.holderCount`.
     *
     * From the TARGET, per spec section 11, and from the same read that
     * produced the actions. Syntra's `AccountEntitlement` rows measure what
     * Provision believes it granted; on a first run, or on a target whose
     * recorded inventory has come apart, every count is zero — and Ruling P25
     * made a zero denominator against a non-zero revocation count a refusal,
     * so building this from the wrong side does not weaken the axis, it blocks
     * every run that would revoke anything.
     */
    const holdersAtTarget = new Map<string, number>();
    for (const object of objects) {
      for (const entitlementId of object.entitlementIds) {
        holdersAtTarget.set(entitlementId, (holdersAtTarget.get(entitlementId) ?? 0) + 1);
      }
    }

    /**
     * Phase 4b. A mirroring target's `OrgUnitContainer` rows, brought into
     * step with the org-unit tree.
     *
     * Here, between reading the target's containers (phase 4) and reading the
     * rows (phase 5), and nowhere else on the run path: the rows are the
     * ladder's org-unit rung, so re-deriving them from the tree this run is
     * about to act on is what makes a unit renamed, re-parented or created
     * since the last run -- by the console, the API or Directory Sync -- land
     * in this plan rather than the next. The containers just read let it
     * settle what the target has confirmed since: a desired row whose OU now
     * exists is adopted, a pending move that landed is cleared.
     *
     * Its own short transaction, like 5a below: it writes, and its failure
     * meaning is its own. Writes rows and one audit event, never the directory.
     * A target that does not mirror returns at once and writes nothing.
     */
    if (prepared.target.mirrorOrgUnits && placesAccountsInContainers) {
      await withTenant(tenantId, (tx) =>
        syncMirroredContainers(tx, {
          tenantId,
          target: prepared.target,
          existingContainers,
          actorUserId: null,
        }),
      );
    }

    /**
     * Phase 5. One short transaction for the whole database-side snapshot.
     *
     * **A known limit, recorded rather than hidden.** This loads every
     * `Person` with every `Contract`, every `TargetAccount` with its held
     * entitlements and every linked `User`, inside one Prisma interactive
     * transaction, under the 5000 ms default (Global Constraint 2). At the
     * 40,000-holding scale the guard's own docstrings assume, that will time
     * out. It is one transaction on purpose — desired state, actual state and
     * the guard's denominators must all describe the same instant, and a
     * snapshot stitched together from four unsynchronised reads is a plan
     * computed against a world that never existed.
     *
     * The fix, when a tenant reaches that size, is paged reads outside a
     * transaction for the person and account sets with a short transaction
     * around only the consistency-critical part, or a raised
     * `transactionOptions.timeout` on this call specifically. Both are
     * deliberate changes and neither is made here on speculation.
     */
    const snapshot = await withTenant(tenantId, async (tx) => {
      const persons = await tx.person.findMany({
        include: { contracts: true },
        // Total and stable. Correlation keys are generated in this order and
        // the generator's numeric suffix makes the order observable: two
        // people with the same name get `anna.novak` and `anna.novak2`, and
        // an unordered read hands them out differently on different runs,
        // proposing a rename of both people to each other's login. Ordered by
        // creation so the person who was there first keeps the plain name.
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      const rules = await tx.businessRule.findMany({
        where: { targetSystemId },
        include: { entitlements: true },
      });
      const entitlements = await tx.entitlement.findMany({ where: { targetSystemId } });
      const accounts = await tx.targetAccount.findMany({
        where: { targetSystemId },
        include: { entitlements: { where: { state: 'held' } } },
      });
      const users = await tx.user.findMany({
        where: { personId: { not: null } },
        select: { id: true, personId: true, status: true },
        // ORDERED, and by `login`. A person may hold several logins and each
        // one now produces its own action, so an unordered read numbers the
        // same two `deactivate_syntra_user` actions differently on two runs
        // over identical data — and `ProvisionAction.sequence` is that index.
        // `createdAt` is no help: Directory Sync writes a source's users in
        // one `createMany` and PostgreSQL's `now()` is transaction start time,
        // so every one of them carries an identical timestamp. `login` is
        // `@@unique([tenantId, login])`, which makes it a TOTAL order inside
        // the tenant this transaction is bound to — no tiebreak needed, and no
        // second column read for one.
        orderBy: { login: 'asc' },
      });
      const grants = await tx.accessGrant.findMany({
        where: {
          targetSystemId,
          resourceType: 'entitlement',
          // Only grants whose window can cover `now`. `scheduled` is excluded
          // here as well as by the date filter in `desiredState`, so a run
          // never even loads a grant that confers nothing.
          status: { in: ['pending', 'active'] },
        },
        select: {
          id: true,
          requestId: true,
          subjectPersonId: true,
          resourceId: true,
          startsAt: true,
          endsAt: true,
        },
      });
      const previous = await tx.provisionRun.findFirst({
        where: { targetSystemId, status: { in: ['applied', 'partially_applied'] } },
        orderBy: { startedAt: 'desc' },
      });
      // Read in the SAME transaction as the persons, not afterwards. A
      // placement written between the two reads would otherwise be a manual
      // move this run does not know about — and the action it would propose
      // is a `modifyDN` putting the person straight back where the template
      // says, which is the exact failure this table exists to prevent.
      const placements = await tx.accountPlacement.findMany({
        where: { targetSystemId },
        select: { personId: true, container: true },
      });
      // Read in the SAME transaction as the persons and the placements, for
      // the reason stated above them: a materialisation written between two
      // reads is one this run would not know about, and the plan it produced
      // would disagree with the console that ordered it.
      const orgUnitContainers = await tx.orgUnitContainer.findMany({
        where: { targetSystemId },
        select: {
          id: true,
          orgUnitId: true,
          dn: true,
          state: true,
          source: true,
          previousDn: true,
        },
      });
      // In the same transaction as the persons: somebody left out a second
      // after this read is left out from the next run, never half of this one.
      const leftOut = await leftOutPersonIds(tx, targetSystemId);
      return {
        persons,
        rules,
        entitlements,
        accounts,
        users,
        grants,
        placements,
        orgUnitContainers,
        leftOut,
        // In the same transaction as the persons: the domains an address may
        // be written in are decided by the state this plan is computed from.
        verifiedEmailDomains: await verifiedEmailDomains(tx),
        previousPersons: previous?.personsWithActiveContract ?? null,
        hasEverApplied: prepared.target.lastAppliedRunAt !== null,
      };
    });

    /**
     * Govern's open revocation orders for this target, as plain values.
     *
     * Read here rather than inside phase 5 for the same reason the SoD facts
     * are: a different subsystem's tables, its own failure meaning, and a
     * budget of its own. Provision never queries Govern beyond this one read,
     * and what comes back is an array of plain values the planner consumes.
     */
    const revocationOrders = await withTenant(tenantId, (tx) =>
      loadRevocationOrders(tx, targetSystemId),
    );

    /**
     * Phase 5a. The segregation-of-duties facts, in a short transaction of
     * their own.
     *
     * Not folded into phase 5: that transaction has its own budget and its own
     * failure meaning, and this read is over Govern's tables rather than
     * Provision's. Null — cheaply, on one `count` — in the overwhelmingly
     * common tenant with no enabled SoD rule, and null again in a tenant whose
     * Govern has never built a readable snapshot. A run must never fail to
     * preview because a governance subsystem has not run yet.
     */
    const sodFacts = await withTenant(tenantId, (tx) => loadSodFactsIfEvaluable(tx));

    /**
     * Phase 5b. The newest access grant behind each holding a request
     * created, so phase 6 can tell a removal an expired grant caused from any
     * other (`grant-expiry.ts`). Its own short read, bounded by those
     * holdings; nothing is read on a target with none.
     */
    const latestGrants = await withTenant(tenantId, (tx) =>
      loadLatestGrants(
        tx,
        targetSystemId,
        snapshot.accounts.flatMap((account) =>
          account.personId === null
            ? []
            : account.entitlements
                .filter((h) => h.origin === 'request')
                .map((h) => ({ personId: account.personId!, entitlementId: h.entitlementId })),
        ),
      ),
    );

    const syntraUserByPerson = new Map<string, SyntraUserFacts[]>();
    for (const user of snapshot.users) {
      // Excluded by the `where` above as well. Kept because it is what narrows
      // `personId` from `string | null` to `string`, and because a grouping
      // keyed on null would put every service account in one bucket.
      if (user.personId === null) continue;
      const facts = { id: user.id, status: user.status };
      const linked = syntraUserByPerson.get(user.personId);
      if (linked === undefined) syntraUserByPerson.set(user.personId, [facts]);
      else linked.push(facts);
    }

    // Phase 6. Pure computation. No transaction, no I/O.
    const horizon = new Date(now.getTime() + prepared.target.preHireDays * MS_PER_DAY);

    // The catalog's stored status, with this run's membership probe merged
    // over it. `unreadable` wins: a group whose membership could not be read
    // must make every rule naming it unresolvable NOW, on this run, not on the
    // next one after phase 7 has written the status down.
    const entitlementStatus = new Map(
      snapshot.entitlements.map((e) => [
        e.id,
        unreadableEntitlementIds.has(e.id)
          ? ('unreadable' as const)
          : (e.status as 'present' | 'missing' | 'unreadable'),
      ]),
    );
    /**
     * The stored condition, PARSED rather than asserted.
     *
     * `condition` is a `Json` column, so what comes back is `unknown` and
     * `as never` was a suppression rather than a check. A row an older version
     * of the schema wrote — or one edited by hand — reaches `evaluateCondition`
     * with an operator the closed set does not contain, and that function's
     * backstops are the last line rather than the control: an unrecognised
     * `op` inside a `not` used to match every person in the tenant.
     *
     * `explain.ts` parses the same column with `safeParse` and treats a failure
     * as "this rule's attribution cannot be computed", which is right for a
     * read-only view. It is not right here. This is the path that writes to a
     * domain controller, and a rule whose condition cannot be read is a rule
     * whose population cannot be computed — evaluating it as matching nobody
     * would compute a desired set without it and propose REVOKING everything
     * it granted. So the run is refused, loudly, naming the rule: phase 7 has
     * not run, so no plan is written, and the target's screen carries the
     * message.
     */
    const ruleFacts: RuleFacts[] = snapshot.rules.map((r) => {
      const parsed = conditionSchema.safeParse(r.condition);
      if (!parsed.success) {
        throw new Error(
          `Run stopped: business rule "${r.name}" (${r.id}) has a condition this version cannot read (${parsed.error.issues[0]?.message ?? 'unparseable condition'}). Fix the rule and run again.`,
        );
      }
      return {
        id: r.id,
        name: r.name,
        condition: parsed.data,
        grantsAccount: r.grantsAccount,
        enabled: r.enabled,
        entitlementIds: r.entitlements.map((j) => j.entitlementId),
      };
    });

    /**
     * Correlation keys that are spoken for, **accumulated across the loop**.
     *
     * Seeded from Syntra's own rows and the target's inventory, and then added
     * to as each person's key is generated. Without the accumulation two new
     * people with the same name are both handed `anna.novak`: neither is in
     * the seed set, the generator's numeric suffix never fires, and the
     * reservation write in phase 7 hits the unique index on
     * `(tenantId, targetSystemId, correlationKey)` — which is the backstop
     * doing its job, but it fails the whole run rather than naming the second
     * person `anna.novak2`, and it fails it again on every retry. `desired.ts`
     * reads this set once per call, so mutating it between calls is what makes
     * the generator see the keys this run has already handed out.
     */
    const takenKeys = new Set([
      ...snapshot.accounts.map((a) => a.correlationKey),
      ...objects.map((o) => o.correlationKey),
    ]);
    const knownByPerson = new Map(snapshot.accounts.map((a) => [a.personId, a]));
    const placementByPerson = new Map(
      snapshot.placements.map((p) => [p.personId, p.container]),
    );

    /**
     * The materialisations, in the two shapes the run needs them.
     *
     * By org unit for the placement ladder -- a person carries a unit id and
     * needs the DN. By lowercased DN for Ruling P9 (revised) -- reconcile
     * holds a container and needs to know whether anybody asked for it.
     *
     * Two views of one read rather than two reads, so they cannot disagree.
     */
    const containerByOrgUnit = new Map(
      snapshot.orgUnitContainers.map((c) => [c.orgUnitId, c.dn]),
    );
    const containerRowsByDn = new Map(
      snapshot.orgUnitContainers.map((c) => [
        c.dn.trim().toLowerCase(),
        // The DN in the case the administrator wrote it, not the lowercased
        // key: it is what a `create_container` action carries and what the
        // directory is asked for.
        {
          id: c.id,
          state: c.state,
          dn: c.dn,
          source: c.source,
          previousDn: c.previousDn,
        },
      ]),
    );

    const desired: DesiredState[] = [];
    const contractsByPerson = new Map<string, ContractFacts[]>();
    // Only the people who have one, which is almost nobody.
    const departureOverrideByPerson = new Map<string, Date>();

    // Indexed ONCE, outside the loop. A per-person query here would be one
    // round trip per person against a 5000 ms transaction budget.
    const grantsByPerson = new Map<string, GrantFacts[]>();
    for (const grant of snapshot.grants) {
      const list = grantsByPerson.get(grant.subjectPersonId) ?? [];
      list.push({
        grantId: grant.id,
        requestId: grant.requestId,
        entitlementId: grant.resourceId,
        startsAt: grant.startsAt,
        endsAt: grant.endsAt,
      });
      grantsByPerson.set(grant.subjectPersonId, list);
    }

    // What this target accepts as a key -- Active Directory's `[a-z0-9.-]`
    // and 20 characters, or an email-shaped username. Resolved once per run
    // from the same config the connector itself was built from.
    const correlationKeyPolicy = correlationKeyPolicyFor(prepared.target.type, config);

    // An Entra ID target completes every userPrincipalName with one domain
    // from its config. Unverified, EVERY create would be an address outside
    // the organisation's domains, so the run fails as a whole and says why,
    // rather than marking each person unprocessable for the same reason.
    assertTargetDomainsVerified(prepared.target.type, config, snapshot.verifiedEmailDomains);

    for (const person of snapshot.persons) {
      const contracts: ContractFacts[] = person.contracts.map((c) => ({
        id: c.id,
        sequence: c.sequence,
        isPrimary: c.isPrimary,
        startDate: c.startDate,
        endDate: c.endDate,
        department: c.department,
        jobTitle: c.jobTitle,
        costCentre: c.costCentre,
        employer: c.employer,
        location: c.location,
        fte: c.fte === null ? null : Number(c.fte),
      }));
      contractsByPerson.set(person.id, contracts);
      if (person.departureOverride) {
        departureOverrideByPerson.set(person.id, person.departureOverride);
      }

      // The columns Person actually has. There is no `email` and no
      // `displayName` on the model, and spec section 15 forbids adding one.
      const linkedLogins = syntraUserByPerson.get(person.id) ?? [];
      const facts: PersonFacts = {
        id: person.id,
        syntraUserId: linkedLogins.length === 1 ? linkedLogins[0]!.id : null,
        givenName: person.givenName,
        familyName: person.familyName,
        nameConvention: person.nameConvention,
        businessEmail: person.businessEmail,
        personalEmail: person.personalEmail,
        status: person.status,
      };

      const state = desiredState({
        person: facts,
        contracts,
        rules: ruleFacts,
        grants: grantsByPerson.get(person.id) ?? [],
        profile: {
          correlationKeyTemplate: prepared.profile.correlationKeyTemplate,
          maxUniquenessAttempts: prepared.profile.maxUniquenessAttempts,
          containerTemplate: prepared.profile.containerTemplate,
          fallbackContainer: prepared.profile.fallbackContainer,
          attributeTemplates: prepared.profile.attributeTemplates as Record<string, string>,
          // `baseDn` is an Active-Directory concept, available to a template as
          // `%baseDn%`; other connector types have no equivalent, so this
          // renders empty rather than assuming an AD-shaped config.
          baseDn: typeof config.baseDn === 'string' ? config.baseDn : '',
        },
        entitlementStatus,
        existingCorrelationKey: knownByPerson.get(person.id)?.correlationKey ?? null,
        takenCorrelationKeys: takenKeys,
        correlationKeyPolicy,
        verifiedEmailDomains: snapshot.verifiedEmailDomains,
        containerOverride: placementByPerson.get(person.id) ?? null,
        // Null for a person with no unit, and for a unit not materialised on
        // THIS target: there is no DN to place them at, and inventing one is
        // the implicit creation Ruling P9 forbids. They fall to the template,
        // which is what makes this adoptable one person at a time.
        orgUnitContainer:
          person.orgUnitId === null
            ? null
            : (containerByOrgUnit.get(person.orgUnitId) ?? null),
        renameEnabled: prepared.target.renameEnabled,
        now,
        horizon,
      });
      const generatedKey = state.account?.correlationKey;
      // Somebody left out of this target is given no name here: a name
      // generated for an account that is never created would push the next
      // person with the same name to `anna.novak2` for nothing. A key they
      // already hold is in `takenKeys` from the seed and stays there.
      if (typeof generatedKey === 'string' && generatedKey !== '' && !snapshot.leftOut.has(person.id)) {
        takenKeys.add(generatedKey);
      }
      desired.push(state);
    }

    /**
     * Reservations held for somebody left out of this target: a `pending` row
     * with no anchor, which names nothing at the target. Removed in phase 7,
     * and left out of `known` now so nothing planned below points at a row
     * that will be gone. Leaving one out of the console removes it at once;
     * this catches a row a run reserved while that was happening.
     */
    const staleReservations = snapshot.accounts.filter(
      (a) => snapshot.leftOut.has(a.personId) && a.status === 'pending' && a.anchor === null,
    );
    const staleReservationIds = new Set(staleReservations.map((a) => a.id));

    const known: KnownAccount[] = snapshot.accounts
      .filter((a) => !staleReservationIds.has(a.id))
      .map((a) => ({
        id: a.id,
        personId: a.personId,
        anchor: a.anchor,
        correlationKey: a.correlationKey,
        status: a.status as KnownAccount['status'],
        disabledAt: a.disabledAt,
        lastAppliedAttributes: (a.lastAppliedAttributes ?? {}) as Record<string, string[]>,
        holdings: a.entitlements.map((h) => ({
          entitlementId: h.entitlementId,
          origin: h.origin as 'rule' | 'request' | 'manual' | 'discovered',
          grantedByRuleId: h.grantedByRuleId,
          grantedByRequestId: h.grantedByRequestId,
        })),
      }));

    const reconciled = reconcile({
      desired,
      known,
      objects,
      remit: prepared.remit,
      // Read in phase 4, not derived from the DNs of the accounts the target
      // returned. Lowercased on both sides because DN comparison is
      // case-insensitive and a profile written in one case and an OU created
      // in another is an ordinary configuration, not an error.
      existingContainers,
      placesAccountsInContainers,
      // In the case the profile produced: `reconcile` lowercases for the
      // comparison and reports the original, so the exception names the
      // container the administrator wrote rather than a mangled one.
      desiredContainers: new Map(
        desired
          .filter((d) => d.account?.required)
          .map((d) => [d.personId, d.account!.container]),
      ),
      desiredContainerRows: containerRowsByDn,
      // Below which a mirrored container's missing ancestors may be created.
      containerBaseDn: baseDnOf(config),
      enforcementMode: prepared.target.enforcementMode as 'additive' | 'authoritative',
      leftOut: snapshot.leftOut,
      unwritableMembership,
    });

    /**
     * Every linked login, GROUPED by person rather than keyed on them.
     *
     * `new Map(users.map((u) => [u.personId, u]))` keeps the last value written
     * for each key, so a person holding two logins arrived at the planner as
     * one, and the other was never proposed for deactivation on their
     * departure — nor on any later run, because nothing re-examines a login no
     * action ever names. `person-service.ts` documents that exact case, "an
     * everyday login and an admin one", and which of the two survived was
     * whichever this read returned last. Ruling P29.
     *
     * No source filter, deliberately. This read has never had one — the field's
     * old comment said "owned by the paired directory source" and did not
     * describe the query — and adding one now would be the change that makes a
     * login linked by hand, or carried by a second source, survive its holder's
     * departure. Narrowing a deprovisioning read is how access outlives
     * employment; this subsystem has found six other routes to that and does
     * not add a seventh for tidiness.
     */
    const plannedActions = planActions({
      desired,
      actual: reconciled.actual,
      containersToCreate: reconciled.containersToCreate,
      intermediateContainers: reconciled.intermediateContainers,
      containersToMove: reconciled.containersToMove,
      placesAccountsInContainers,
      contractsByPerson,
      departureOverrideByPerson,
      syntraUserByPerson,
      pairedDirectorySource: prepared.target.pairedDirectorySourceId !== null,
      revocationOrders,
      leftOut: snapshot.leftOut,
      unwritableMembership,
      requireDirectMembership:
        (config as { requireDirectMembership?: unknown }).requireDirectMembership === true,
      ladder: {
        entitlementRevocationDelayDays: prepared.target.entitlementRevocationDelayDays,
        disableGraceDays: prepared.target.disableGraceDays,
        archiveAfterDays: prepared.target.archiveAfterDays,
        deleteAfterDays: prepared.target.deleteAfterDays,
        reenableWithoutConfirmationDays: prepared.target.reenableWithoutConfirmationDays,
        renameEnabled: prepared.target.renameEnabled,
      },
      now,
    });

    /**
     * Capability enforcement (backlog 18). Every connector write the plan
     * proposes is checked against the exact adapter release and the target's
     * own advertised capabilities. A refused action is KEPT -- written with
     * status `refused` and the reason, so the preview shows what would have
     * happened and why it will not -- but it is taken out of everything that
     * would act on it: the guard's arithmetic, the counts of what will be
     * written, and the revocation orders this plan consumes.
     *
     * Refusal is per action, not per run. One uncertified capability must
     * not hold up a leaver's disable on the same target.
     */
    const refusalByIndex = new Map<number, string>();
    plannedActions.forEach((action, index) => {
      const refusal = adapter.refusalFor(action.actionType);
      if (refusal !== null) refusalByIndex.set(index, refusal);
    });
    const capabilityRefusal = summariseRefusals([...refusalByIndex.values()]);

    /**
     * Processing restriction (a data-subject request, backlog #70). For a
     * person whose processing is restricted, every action that would WRITE
     * their data to a target or WIDEN their access is withheld: kept on the
     * plan as `refused` with the case named, exactly like a capability
     * refusal, so the preview shows what did not happen and why. Actions that
     * narrow access -- disable, archive, revoke, deactivate -- still run: a
     * restriction must never keep a leaver's access alive. The delete is
     * withheld: it erases, and the account is already disabled.
     *
     * Kept apart from `refusalByIndex` so the capability counts on the run
     * still mean what they say.
     */
    const restrictedCase = new Map(
      snapshot.persons
        .filter((p) => p.processingRestrictedAt !== null)
        .map((p) => [p.id, p.processingRestrictedCaseId ?? 'unknown']),
    );
    const withheldByIndex = new Map<number, string>();
    if (restrictedCase.size > 0) {
      plannedActions.forEach((action, index) => {
        if (refusalByIndex.has(index) || action.personId === null) return;
        const caseId = restrictedCase.get(action.personId);
        if (caseId === undefined || !RESTRICTION_WITHHELD_ACTIONS.has(action.actionType)) return;
        withheldByIndex.set(
          index,
          `withheld: processing of this person is restricted by privacy case ${caseId}`,
        );
      });
    }
    /**
     * Membership writes the target cannot take. Kept on the plan, where the
     * administrator reads why, and out of everything that acts on it -- the
     * same treatment as a capability refusal, with a different status:
     * `skipped` for a group whose members the target decides (the run is
     * not failed for it), `refused` for a permission the connection lacks.
     */
    const membershipByIndex = new Map<number, { status: 'skipped' | 'refused'; message: string }>();
    plannedActions.forEach((action, index) => {
      if (refusalByIndex.has(index) || withheldByIndex.has(index)) return;
      if (action.entitlementId === null) return;
      if (action.actionType !== 'grant_entitlement' && action.actionType !== 'revoke_entitlement') return;
      const facts = writeFacts.get(action.entitlementId);
      if (facts === undefined) return;
      const verb = action.actionType === 'grant_entitlement' ? 'granted' : 'revoked';
      if (!facts.manageable) {
        membershipByIndex.set(index, {
          status: 'skipped',
          message: `Cannot be ${verb} here: ${facts.reason ?? 'the target sets this membership itself'}.`,
        });
      } else if (facts.writeRefusal !== null) {
        membershipByIndex.set(index, { status: 'refused', message: facts.writeRefusal });
      }
    });

    const actions = plannedActions.filter(
      (_, index) =>
        !refusalByIndex.has(index) && !withheldByIndex.has(index) && !membershipByIndex.has(index),
    );

    /**
     * Removals of what an expired access grant created. The guard leaves them
     * out of the first-run review and the thresholds; everything else in this
     * plan is measured as before. The action's message says so, so the
     * preview shows why a revocation was not counted.
     */
    const expiryRemovals = grantExpiryRemovals({
      actions,
      holdingsByAccount: new Map(known.map((account) => [account.id, account.holdings])),
      latestGrants,
    });
    for (const action of expiryRemovals) {
      action.message = grantExpiryMessage(
        latestGrants.get(grantKey(action.personId!, action.entitlementId!))?.endsAt ?? null,
      );
    }

    const personsWithActiveContract = snapshot.persons.filter((p) =>
      p.contracts.some(
        (c) =>
          c.startDate.getTime() <= now.getTime() &&
          (c.endDate === null || c.endDate.getTime() >= now.getTime()),
      ),
    ).length;

    /**
     * The guard, at the call site.
     *
     * `autoApply` is not consulted here and is not an input to
     * `evaluateProvisionGuard`. There is deliberately no path by which a
     * schedule waives it: an unattended run is the case the control exists
     * for, and confirmation is a person reading numbers, which a scheduler
     * cannot do.
     *
     * People left out of this target move no number here but their own
     * actions, which are not planned and so not counted. The denominators are
     * what the target returns and the HR population, and leaving somebody out
     * changes neither: their account is still at the target (as an orphan's
     * is), and `personsWithActiveContract` above counts every person. So an
     * exclusion can neither read as a mass leave nor make a real one look
     * smaller.
     */
    const guardVerdict = evaluateProvisionGuard({
      actions,
      thresholds: {
        createAccountThresholdPercent: prepared.target.createAccountThresholdPercent,
        disableAccountThresholdPercent: prepared.target.disableAccountThresholdPercent,
        archiveAccountThresholdPercent: prepared.target.archiveAccountThresholdPercent,
        deleteAccountThresholdPercent: prepared.target.deleteAccountThresholdPercent,
        revokeEntitlementThresholdPercent:
          prepared.target.revokeEntitlementThresholdPercent,
        deactivateSyntraUserThresholdPercent:
          prepared.target.deactivateSyntraUserThresholdPercent,
        perEntitlementThresholdPercent: prepared.target.perEntitlementThresholdPercent,
        maxContainerCreatesPerRun: prepared.target.maxContainerCreatesPerRun,
        personPopulationDropPercent: prepared.target.personPopulationDropPercent,
      },
      accountsAtTarget: objects.length,
      // No `|| known.length` fallback. Substituting Syntra's belief whenever
      // NO account at the target is enabled replaces the denominator on
      // exactly the input the disable guard exists for -- "everything is
      // disabled" -- with a number that makes the percentage look small. If
      // the denominator is genuinely zero, the zero-accounts refusal or the
      // first-run confirmation has already caught it.
      activeAccountsAtTarget: objects.filter((o) => o.enabled).length,
      entitlementHoldingsAtTarget: objects.reduce(
        (total, o) => total + o.entitlementIds.length,
        0,
      ),
      activeSyntraUsersLinked: snapshot.users.filter((u) => u.status === 'active').length,
      holderCountByEntitlement: holdersAtTarget,
      entitlementNameById: new Map(snapshot.entitlements.map((e) => [e.id, e.displayName])),
      personsWithActiveContract,
      previousPersonsWithActiveContract: snapshot.previousPersons,
      hasEverApplied: snapshot.hasEverApplied,
      grantExpiryRemovals: expiryRemovals,
    });

    /**
     * The segregation-of-duties axis of the guard (spec section 5).
     *
     * The plan's OWN actions, not the tenant's standing violations: a run is
     * confirmed for what it would INTRODUCE, not for what is already true. An
     * administrator told to confirm a violation that predates the run learns
     * to confirm without reading, which costs more than the axis buys.
     *
     * `sodImpact` is pure and takes plain values, so `run-service.ts` gains no
     * dependency on a running Govern — phase 5a read three Govern tables and
     * this hands their rows to a function.
     *
     * **It never refuses and never makes a person unprocessable.** A person
     * whose contract entitles them to both sides is not doing anything wrong,
     * and refusing to provision them would mean they cannot do their job
     * because of a rule somebody else wrote: the unprocessable-person trap
     * Provision's whole exception model exists to avoid, inverted and produced
     * by a governance control. So this only ever ADDS a reason and only ever
     * sets `requiresConfirmation` — a hard refusal already standing is left
     * hard, and a clean verdict becomes a confirmable one, never a refusal.
     */
    const sodWouldGrant = new Map<string, PersonHolding[]>();
    if (sodFacts !== null) {
      // Built once. A `find` per granted action is quadratic in the plan, and
      // a plan is exactly the thing that gets large.
      const entitlementNames = new Map(
        snapshot.entitlements.map((e) => [e.id, e.displayName]),
      );
      for (const action of actions) {
        if (action.actionType !== 'grant_entitlement') continue;
        if (action.entitlementId === null) continue;
        // Segregation of duties is per PERSON. An action carrying no person —
        // an orphan account's — has no subject to evaluate, and the hole it
        // leaves is already a Govern finding in its own right.
        if (action.personId === null) continue;
        const personId = action.personId;
        const list = sodWouldGrant.get(personId) ?? [];
        list.push({
          // The same resource identity Govern's collector writes for a target
          // entitlement holding: the target's id, `targetEntitlement`, and the
          // entitlement's id. A different spelling here would evaluate every
          // rule against nothing and report every plan clean.
          systemId: targetSystemId,
          resourceKind: 'targetEntitlement',
          resourceId: action.entitlementId,
          resourceName: entitlementNames.get(action.entitlementId) ?? action.entitlementId,
          contractIds: [],
        });
        sodWouldGrant.set(personId, list);
      }
    }
    const sod =
      sodFacts === null
        ? null
        : sodImpact({
            rules: sodFacts.rules,
            holdingsByPerson: sodFacts.holdingsByPerson,
            wouldGrant: sodWouldGrant,
            unevaluable: sodFacts.unevaluable,
          });
    const sodReasons: string[] = [];
    if (sod !== null && sod.introducedCritical > 0) {
      const named = sod.introduced.filter((i) => i.severity === 'critical');
      sodReasons.push(
        `would introduce ${sod.introducedCritical} critical segregation-of-duties ` +
          `violation${sod.introducedCritical === 1 ? '' : 's'}: ` +
          [...new Set(named.slice(0, 5).map((i) => i.ruleName))].join(', '),
      );
    }
    const sodVerdict: GuardVerdict =
      sodReasons.length === 0
        ? guardVerdict
        : guardVerdict.blocked
          ? {
              blocked: true,
              // A run refused OUTRIGHT stays refused outright. Segregation of
              // duties may raise a clean run to "confirm first"; it may never
              // lower an unevaluable directory to "confirm and proceed".
              requiresConfirmation: guardVerdict.requiresConfirmation,
              reasons: [...guardVerdict.reasons, ...sodReasons],
            }
          : { blocked: true, requiresConfirmation: true, reasons: sodReasons };

    /**
     * A release past its deprecation date with no active override writes
     * nothing. A refusal outright -- `requiresConfirmation: false` -- because
     * the remedy is a different release or an audited, time-bounded
     * override, never a tick on this run.
     */
    const verdict: GuardVerdict =
      adapter.writesBlockedReason === null ||
      !plannedActions.some((a) => isConnectorCapability(a.actionType))
        ? sodVerdict
        : {
            blocked: true,
            requiresConfirmation: false,
            reasons: [...(sodVerdict.blocked ? sodVerdict.reasons : []), adapter.writesBlockedReason],
          };

    // Nobody left out of this target is a working-list item for it: nothing
    // is being done for them here, so nothing is stuck.
    const managed = desired.filter((d) => !snapshot.leftOut.has(d.personId));
    const exceptions = [
      ...managed
        .filter((d) => d.unprocessable !== null)
        .map((d) => ({ personId: d.personId, ...d.unprocessable! })),
      // A grant that named an entitlement the catalog does not hold. Skipped
      // by `desiredState` rather than made unprocessable -- one bad request
      // must not revoke everything else the person holds -- and surfaced here
      // so somebody works it down. The alternative is a request that was
      // approved, produced no action, and said nothing.
      ...managed.flatMap((d) =>
        d.grantExceptions.map((g) => ({
          personId: d.personId,
          kind: 'unresolvable_grant' as const,
          message: g.message,
        })),
      ),
      ...[...reconciled.extraUnprocessable].map(([personId, value]) => ({
        personId,
        ...value,
      })),
    ];
    // The column counts PEOPLE. A person can collect one verdict from
    // `desiredState` and a second from `reconcile` — `unresolvable_rule` is
    // scoped to grants, so reconciliation carries on and may still find their
    // account in conflict — and reporting two would make the run's own summary
    // disagree with the list of names underneath it.
    const personsUnprocessable = new Set(exceptions.map((e) => e.personId)).size;

    const counts = (type: string) => actions.filter((a) => a.actionType === type).length;

    // Phase 7a. The two OBSERVATIONS of the target, each in short transactions
    // of its own rather than inside the plan's. See `writeDriftFindings` and
    // `writeHolderCounts`: both are data-bound, and a data-bound loop inside a
    // 5000 ms transaction is the defect this package has already shipped
    // seven times. Before the plan and not after it, so that a run which
    // cannot finish them writes no plan either — the same failure rule phase 7
    // already has, rather than a second one.
    //
    // Checkpointed first: a request that arrived during the read or the pure
    // computation stops the run before it records observations for a plan
    // that will never exist.
    await checkpoint();
    await writeDriftFindings(tenantId, targetSystemId, run.id, reconciled.findings);
    await writeHolderCounts(tenantId, targetSystemId, snapshot.entitlements, holdersAtTarget);
    await writeInheritedHoldings(tenantId, snapshot.accounts, objects);

    // Phase 7. The PLAN, together.
    return await withTenant(tenantId, async (tx) => {
      const bound = await currentTenant(tx);

      // The last checkpoint, and the one that closes the race: a conditional
      // write to the run row before any of the plan. A request committed
      // before it makes it match nothing, and the throw rolls back everything
      // below. A request arriving after it waits on this row lock, then finds
      // `previewed` or `blocked` and cancels that outright — with the plan's
      // actions abandoned by `requestCancelProvisionRun`.
      const claimed = await tx.provisionRun.updateMany({
        where: { id: run.id, ...noActiveRequest() },
        data: { lastProgressAt: new Date() },
      });
      if (claimed.count === 0) throw new RunCancelledSignal(run.id);

      /**
       * The account has a durable identity in Syntra before it has one in the
       * target.
       *
       * Nothing else in the system creates a `TargetAccount`. Without this,
       * `planActions` emits `create_account` with `accountId: null`, the apply
       * resolves no account, and Task 14's `finish()` — which guards every
       * inventory write behind `if (status === 'applied' && meta.accountId)` —
       * skips the anchor, the status, the `createdActionId`, the applied
       * attributes and the `AccountEntitlement` row. Every one of them. The
       * next run then sees no account, computes `existsAtTarget: false`,
       * proposes `create_account` again, and the connector finds an object
       * under the same `sAMAccountName` carrying a different actionId and
       * returns `conflict` — so every person Provision ever created ends up
       * permanently in conflict on run two.
       *
       * Spec section 5: the correlation key is reserved HERE, by the unique
       * index on `(tenantId, targetSystemId, correlationKey)`, before anything
       * is written to the target — which is what makes two concurrent runs
       * generating the same login a race the database refuses rather than one
       * the application is trusted to avoid.
       *
       * `status: 'pending'` and a null anchor: the row is a reservation, not a
       * claim that the account exists. `reconcile` knows not to treat a
       * pending row as a vanished account, and the partial unique index on
       * `anchor` permits many null anchors and only one of each real one.
       *
       * Written with `createMany` rather than a per-person `upsert`: an upsert
       * loop is one round trip per person inside a transaction on a 5000 ms
       * budget, which at four thousand joiners cannot finish, aborts with
       * P2028, and fails identically on every retry. The upsert's `update` was
       * `{}` — an existing account's status, anchor and applied attributes
       * belong to the apply, not to a preview — so `skipDuplicates` says
       * exactly the same thing in one statement.
       */
      if (staleReservations.length > 0) {
        await tx.targetAccount.deleteMany({
          where: {
            id: { in: staleReservations.map((a) => a.id) },
            status: 'pending',
            anchor: null,
          },
        });
      }

      // `managed`: nobody left out of this target is given a reservation.
      const needReservation = managed.filter((state) => {
        // RULING P23. `state.unprocessable` is not a blanket skip: it carries
        // a scope, and at `grants` scope only the person's entitlement set is
        // unknown. Skipping every unprocessable person here reserves no row,
        // so no account is created, so somebody who should have one silently
        // never gets it because a rule names an entitlement that was deleted.
        // Decided by the same function `reconcile` and `plan` decide it with,
        // rather than restated — three modules with three copies of this rule
        // is three chances for one of them to disagree.
        const scope = state.unprocessable
          ? unprocessableScope(state.unprocessable.kind)
          : null;
        if (scope === 'all') return false;
        if (state.notYetStarted) return false;
        // Reconciliation refused this person after desired state was computed
        // — their container is not there, their account is in conflict, or the
        // target could not be read in full for them. `planActions` proposes
        // nothing for them (they have no `actual` entry), so a reservation
        // here would sit `pending` forever, holding a login nobody will ever
        // be given, against a person nobody is acting on. Reserve exactly the
        // set the plan can name.
        if (reconciled.extraUnprocessable.has(state.personId)) return false;
        if (!state.account?.required) return false;
        return state.account.correlationKey !== null;
      });

      if (needReservation.length > 0) {
        await tx.targetAccount.createMany({
          data: needReservation.map((state) => ({
            tenantId: bound,
            targetSystemId,
            personId: state.personId,
            correlationKey: state.account!.correlationKey!,
            status: 'pending',
          })),
          skipDuplicates: true,
        });
      }

      const reservedRows = await tx.targetAccount.findMany({
        where: {
          targetSystemId,
          personId: { in: needReservation.map((state) => state.personId) },
        },
        select: { id: true, personId: true },
      });
      const accountIdByPerson = new Map(reservedRows.map((r) => [r.personId, r.id]));
      // `skipDuplicates` swallows a violation of EITHER unique index, and the
      // second one is on the correlation key. A row skipped because another
      // person already holds that login would otherwise leave this person's
      // `create_account` carrying a null accountId — the exact silent state
      // the reservation exists to prevent — so it is a refusal instead.
      const unreserved = needReservation.filter(
        (state) => !accountIdByPerson.has(state.personId),
      );
      if (unreserved.length > 0) {
        throw new Error(
          `Could not reserve accounts for ${unreserved.length} ${unreserved.length === 1 ? 'person' : 'people'}: ` +
            `correlation key ${unreserved[0]!.account!.correlationKey} is already held by another account.`,
        );
      }

      await tx.provisionAction.createMany({
        data: plannedActions.map((a, index) => ({
          tenantId: bound,
          runId: run.id,
          actionType: a.actionType,
          personId: a.personId,
          // The reserved row, for the actions the planner could not name one
          // for -- everything for a person who had no account before this run.
          accountId:
            a.accountId ??
            (a.personId === null ? null : (accountIdByPerson.get(a.personId) ?? null)),
          entitlementId: a.entitlementId,
          before: (a.before ?? undefined) as never,
          after: (a.after ?? undefined) as never,
          attributedRuleIds: a.attributedRuleIds,
          // Exactly one grant, or none. A person holding one entitlement
          // through two grants is possible only through the extension path,
          // where the superseding grant replaces the old one before the run --
          // so a second id here would mean the supersession did not happen,
          // and writing an arbitrary one of the two would attach the outcome
          // to the wrong request.
          grantId:
            a.attributedGrantIds.length === 1 ? a.attributedGrantIds[0]! : null,
          requiresConfirmation: a.requiresConfirmation,
          // The Govern order this action executes, so the audit event at
          // apply time can name the human, the campaign and the decision.
          revocationOrderId: a.revocationOrderId,
          // A refused action carries the refusal as its message and a status
          // the apply never selects. Written in sequence with the rest, so the
          // preview shows it exactly where it would have run.
          ...(refusalByIndex.has(index)
            ? { status: 'refused', message: refusalByIndex.get(index)! }
            : withheldByIndex.has(index)
              ? { status: 'refused', message: withheldByIndex.get(index)! }
              : membershipByIndex.has(index)
                ? membershipByIndex.get(index)!
                : { message: a.message }),
          // `planActions` already returned these sorted by ACTION_ORDER, and
          // this is what preserves that through the write. `createdAt` cannot:
          // PostgreSQL's `now()` is transaction start time, so every row this
          // `createMany` writes carries an identical timestamp and ordering by
          // it imposes no order at all -- which lets a grant be attempted
          // before the create it depends on, nondeterministically.
          sequence: index,
        })),
      });

      // The orders this plan consumed are `planned`, so the next run does
      // not propose them again. A one-shot term is consumed once.
      const plannedOrderIds = [
        ...new Set(
          actions
            .map((a) => a.revocationOrderId)
            .filter((id): id is string => id !== null),
        ),
      ];
      if (plannedOrderIds.length > 0) {
        await tx.revocationOrder.updateMany({
          where: { id: { in: plannedOrderIds }, status: 'open' },
          data: { status: 'planned', plannedAt: new Date() },
        });
      }

      await tx.provisionException.createMany({
        data: exceptions.map((e) => ({
          tenantId: bound,
          runId: run.id,
          personId: e.personId,
          targetSystemId,
          kind: e.kind,
          message: e.message,
        })),
      });

      /**
       * The membership probe's verdict, written down so the catalog screen and
       * the rules editor can show it and so the next run starts from it.
       *
       * Only entitlements this run actually probed move. The promotion is
       * keyed on `in: readable` and never on `notIn: unreadable`: with nothing
       * unreadable, `notIn: []` matches every row (the same Prisma semantics
       * that made an empty catalog read condemn a whole catalog in Task 12),
       * so a group that was never probed — out of remit now, or absent from
       * this run's catalog read — would be promoted to `present` on the
       * strength of not having failed a check it never took. `missing` is left
       * to `refreshEntitlements`, which is the function that knows about it.
       */
      if (unreadableEntitlementIds.size > 0) {
        await tx.entitlement.updateMany({
          where: { targetSystemId, id: { in: [...unreadableEntitlementIds] } },
          data: { status: 'unreadable' },
        });
      }
      if (readableEntitlementIds.size > 0) {
        await tx.entitlement.updateMany({
          where: {
            targetSystemId,
            status: 'unreadable',
            id: { in: [...readableEntitlementIds] },
          },
          data: { status: 'present' },
        });
      }

      const status = verdict.blocked ? 'blocked' : 'previewed';
      const blockedReason = verdict.blocked ? verdict.reasons.join('; ') : null;

      const updated = await tx.provisionRun.update({
        where: { id: run.id },
        data: {
          status,
          finishedAt: new Date(),
          requiresConfirmation: verdict.blocked ? verdict.requiresConfirmation : false,
          blockedReason,
          personsEvaluated: snapshot.persons.length,
          personsWithActiveContract,
          personsUnprocessable,
          accountsReadFromTarget: objects.length,
          // Read FROM THE TARGET in phase 4, which is what the column says.
          // `snapshot.entitlements.length` is Syntra's own catalog and would
          // report a number the target never gave.
          entitlementsReadFromTarget: catalog.length,
          createAccountCount: counts('create_account'),
          updateAccountCount: counts('update_account'),
          enableAccountCount: counts('enable_account'),
          disableAccountCount: counts('disable_account'),
          archiveAccountCount: counts('archive_account'),
          deleteAccountCount: counts('delete_account'),
          renameAccountCount: counts('rename_account'),
          grantEntitlementCount: counts('grant_entitlement'),
          revokeEntitlementCount: counts('revoke_entitlement'),
          deactivateSyntraUserCount: counts('deactivate_syntra_user'),
          reactivateSyntraUserCount: counts('reactivate_syntra_user'),
          adapterVersion: adapter.release.adapterVersion,
          capabilityRefusedCount: refusalByIndex.size,
          capabilityRefusal,
        },
      });

      if (options.receiptId) {
        const receipt = await tx.personProvisionReceipt.findUniqueOrThrow({ where: { id: options.receiptId } });
        const state = desired.find((item) => item.personId === receipt.personId);
        const leftOut = snapshot.leftOut.has(receipt.personId);
        await tx.personProvisionReceipt.update({ where: { id: receipt.id }, data: {
          evidence: {
            accountRequired: !leftOut && (state?.account?.required ?? false),
            leftOut,
            notYetStarted: state?.notYetStarted ?? false,
            evaluated: state !== undefined,
            exceptions: exceptions.filter((item) => item.personId === receipt.personId),
            plannedActionIds: actions.filter((item) => item.personId === receipt.personId).map((item) => item.actionType),
          },
        } });
      }

      await tx.targetSystem.update({
        where: { id: targetSystemId },
        data: { lastRunAt: new Date() },
      });

      await recordEvent(tx, {
        actorUserId: null,
        action: 'provision.run.preview',
        targetType: 'ProvisionRun',
        targetId: run.id,
        outcome: 'success',
        sourceIp: null,
        payload: {
          status,
          actions: actions.length,
          exceptions: exceptions.length,
          drift: reconciled.findings.length,
          blockedReason,
          adapterVersion: adapter.release.adapterVersion,
          adapterSource: adapter.resolved.source,
          refused: refusalByIndex.size,
          capabilityRefusal,
        },
      });

      return {
        id: updated.id,
        status: updated.status,
        requiresConfirmation: updated.requiresConfirmation,
        blockedReason: updated.blockedReason,
      };
    });
  } catch (cause) {
    if (cause instanceof RunCancelledSignal) {
      // Honoured at a checkpoint: no plan was written, and the run says
      // `cancelled` rather than `failed` because nothing went wrong. Returned
      // rather than rethrown — a scheduled job that sees `cancelled` simply
      // does not apply.
      await withTenant(tenantId, (tx) => honourProvisionCancellation(tx, run.id, 'preview'));
      return { id: run.id, status: 'cancelled', requiresConfirmation: false, blockedReason: null };
    }
    // A run that fails partway writes no plan at all — the actions, the
    // exceptions and the terminal status are all in phase 7's single
    // transaction, which never ran.
    //
    // The failure of this write is swallowed deliberately. It is the last
    // thing standing between the caller and the real error, and a database
    // that has just gone away would otherwise replace "domain controller
    // unreachable" with a connection error about the bookkeeping — losing the
    // only piece of information anybody needed. The run stays `running` and
    // the next run adopts it.
    //
    // A pending cancellation no checkpoint reached is resolved as moot in the
    // same write: the run ended on its own.
    await withTenant(tenantId, (tx) =>
      finishWithCancellationCheck(cancellableRuns(tx), run.id, {
        status: 'failed',
        finishedAt: new Date(),
        error: storableCause(cause),
      }),
    ).catch(() => undefined);
    throw cause;
  }
}
