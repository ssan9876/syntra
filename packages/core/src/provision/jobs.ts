import { withTenant } from '@syntra/db';
import type { TargetConnector } from '@syntra/connectors';
import { oplog } from '@syntra/connectors';
import { recordEvent } from '../audit/audit-service.js';
import type { Transport } from '../notify/notification-service.js';
import { LONG_RUNNING_QUEUE, scopeGroup, type Scheduler } from '../jobs/scheduler.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { applyProvisionRun } from './apply.js';
import { ExternalWritesPausedError } from './target-write-stop.js';
import { AdapterWritesBlockedError } from './adapter-rollout.js';
import { ProvisionRunInFlightError, previewProvisionRun } from './run-service.js';
import { claimSyntraUsers, enqueuePairedSync } from './syntra-user.js';
import { PERSON_PROVISION_JOB, runPersonProvision, type PersonProvisionPayload } from './person-receipts.js';
import { STALE_RUN_MS } from './run-gate.js';

export const PROVISION_JOB = 'provision.run';

export interface ProvisionJobPayload {
  tenantId: string;
  targetSystemId: string;
  /**
   * A person asked for this run (`POST /targets/:id/runs`), as opposed to the
   * schedule or an automation. The one difference: a `previewed` plan left on
   * the target is SUPERSEDED rather than skipped for -- somebody asking for a
   * new plan is asking for the old one to be replaced, and its plan would be
   * recomputed anyway. A run held for confirmation is still not stepped over;
   * see `awaitingDecision`.
   */
  requested?: boolean;
}

/** A background job has no request and therefore no bound tenant. */
export function provisionJobPayload(
  tenantId: string,
  targetSystemId: string,
  options: { requested?: boolean } = {},
): ProvisionJobPayload {
  return options.requested ? { tenantId, targetSystemId, requested: true } : { tenantId, targetSystemId };
}

/**
 * The schedule key for one target on the shared `provision.run` queue.
 *
 * pg-boss keys its schedule table on `(queue name, key)`, and `key` defaults
 * to the empty string — so without this, every target scheduled on this queue
 * writes the same row and only the last one survives. That exact bug shipped
 * once on the sync queue: all sources shared `key: ''` and only the last one
 * in the last tenant ever ran. The tenant is in the key as well as the target
 * because the schedule table is where anyone debugging a schedule that did not
 * fire will be looking.
 */
export function provisionScheduleKey(
  tenantId: string,
  targetSystemId: string,
): string {
  return `${tenantId}/${targetSystemId}`;
}

/** What scheduling a target needs to know about it. */
export interface SchedulableTarget {
  id: string;
  schedule: string | null;
  enabled: boolean;
}

/**
 * Brings the scheduler into line with one target's current settings.
 *
 * Called at boot for every target, and again on every create, update and
 * delete — without which a target created with a cron expression is not
 * scheduled until the process restarts, and one whose schedule was cleared
 * keeps running on the old one.
 *
 * A target that is disabled or has no cron expression is **unscheduled rather
 * than skipped**. Skipping would be right only if it had never been scheduled;
 * for a target that just had `enabled` turned off it would leave the old
 * schedule firing against a target the administrator believes is stopped.
 * The empty string counts as no cron expression for the same reason it counts
 * as no pattern everywhere else on this slice: it is not an expression, and
 * pg-boss would either refuse it or store a schedule nobody wrote.
 */
export async function applyTargetSchedule(
  scheduler: Scheduler,
  tenantId: string,
  target: SchedulableTarget,
): Promise<void> {
  const key = provisionScheduleKey(tenantId, target.id);

  if (!target.enabled || !target.schedule) {
    await scheduler.unschedule(PROVISION_JOB, key);
    return;
  }

  await scheduler.schedule(
    PROVISION_JOB,
    target.schedule,
    provisionJobPayload(tenantId, target.id),
    key,
  );
}

/** Removes a deleted target's schedule, so it cannot fire against nothing. */
export async function removeTargetSchedule(
  scheduler: Scheduler,
  tenantId: string,
  targetSystemId: string,
): Promise<void> {
  await scheduler.unschedule(
    PROVISION_JOB,
    provisionScheduleKey(tenantId, targetSystemId),
  );
}

/**
 * The four statuses `provision_run_one_non_terminal` covers, verbatim.
 *
 * Kept identical to `run-service.ts`'s own list and to the migration. A status
 * the index constrains and this list omits is a target the scheduler keeps
 * firing at while every create is refused, recording nothing — so a target
 * unrunnable since a crash would look exactly like one running cleanly, which
 * is precisely what Ruling P4 forbids.
 */
const NON_TERMINAL = ['running', 'previewed', 'blocked', 'applying'] as const;

/**
 * Whether this run is a question somebody has been asked and has not answered.
 *
 * **Not the status alone.** `blocked` covers two different refusals and only
 * one of them is a question. A run blocked with `requiresConfirmation: true`
 * is a plan over a threshold, waiting for a person to read the numbers and
 * decide — superseding it every night would make the review screen a thing
 * people stop opening. A run blocked with `requiresConfirmation: false` was
 * refused outright: `applyProvisionRun` throws
 * `ProvisionRunNotConfirmableError` for it unconditionally, no route applies
 * it, and there is nothing an administrator could usefully confirm. Nobody can
 * decide anything about it, so it is not awaiting a decision.
 *
 * Treating those two alike is what wedged a target permanently. All five of
 * the guard's non-confirmable refusals — an unreachable target, a collapsed
 * person population, an axis with no denominator — are transient conditions
 * the administrator goes and fixes. They fix the cause, and then the dead run
 * blocks every later scheduled run for ever while `consecutiveSkippedRuns`
 * counts up, because it can neither be applied nor superseded. Recovery took
 * database surgery.
 */
function awaitingDecision(run: {
  status: string;
  requiresConfirmation: boolean;
}): boolean {
  if (run.status === 'previewed') return true;
  return run.status === 'blocked' && run.requiresConfirmation;
}

/**
 * How long a `running` or `applying` run may sit before it is treated as the
 * wreckage of a dead process rather than as work in progress.
 *
 * This exists because the skip rule and the partial unique index together can
 * recreate the defect the index has already caused twice on this programme: a
 * "one non-terminal row per target" index whose stale rows nothing clears.
 * `previewProvisionRun` has the supersession path — it adopts every
 * non-terminal run before it starts a new one — but a skip check that refuses
 * to call it for *any* `running` row means a process killed in phase 4 leaves
 * that row behind for ever and the schedule never runs again. The counter
 * would make that visible, which is Ruling P4 satisfied; it would not make it
 * recoverable without a human pressing a button, which is not.
 *
 * Six hours, and the direction of the error is deliberate. Too short and a
 * genuinely long run is adopted out from under a live process; too long and a
 * crashed target waits, loudly counting skips, for a recovery that is coming.
 * Six hours is longer than any single directory read or apply this system has
 * been measured doing and shorter than the interval at which a nightly
 * schedule would notice.
 *
 * It applies **only** to `running` and `applying`. A `previewed` run, and a
 * `blocked` run that requires confirmation, is somebody's outstanding
 * decision rather than wreckage: ageing one out would silently supersede a
 * plan a person was asked to approve, which is the whole reason the skip rule
 * exists. A `blocked` run that does NOT require confirmation is neither —
 * see `awaitingDecision`, which supersedes it without waiting for this
 * interval at all, because no elapsed time makes an unconfirmable refusal
 * into something a person can act on.
 */
export { STALE_RUN_MS };

/** `2026-08-01 03:00 UTC`: a time a person reads in a skip reason. */
const minuteUtc = (d: Date): string => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export interface RunProvisionJobOptions {
  /**
   * The connector to run against. Every other entry point in this plan takes
   * one; without it here, the job's own tests reach for a real domain
   * controller, `previewProvisionRun` marks the run failed and rethrows, and
   * every assertion after the call is unreachable.
   */
  connector?: TargetConnector<never>;
  /**
   * How a created account's initial password is delivered.
   *
   * An unattended `autoApply` run creates accounts, and without a transport
   * here every one of those passwords is sealed into the vault and delivered
   * to nobody — which is the whole of Ruling P12 reintroduced on the one path
   * where no human is watching. `registerProvisionJobs` takes it and passes it
   * down; `applyProvisionRun` carries it to `applyOneAction` and on to
   * `finish`, which is where the message is queued.
   */
  transport?: Transport;
  /**
   * PUBLIC_URL, which the one-time pickup link in that message is built on.
   * Carried beside the transport for the same reason: without it an
   * unattended create has no link to send, and says so in the audit trail.
   */
  publicUrl?: string;
  /** Injected only by tests. The default is the real function. */
  preview?: typeof previewProvisionRun;
  /** Injected only by tests. The default is the real function. */
  apply?: typeof applyProvisionRun;
}

/**
 * Records a skipped scheduled run where somebody looks.
 *
 * Ruling P4: on the target's own row, which the targets list and the target's
 * screen both render — not only in an audit event. The audit event is written
 * as well, and in addition rather than instead.
 *
 * One short transaction: an increment, a timestamp, a reason and the event.
 * No network and no read of the target.
 */
async function recordSkip(
  tenantId: string,
  targetSystemId: string,
  reason: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  oplog('warn', `provisioning run skipped: ${reason.replace(/^Skipped:\s*/, '')}`, { tenantId, targetSystemId, ...detail });
  await withTenant(tenantId, async (tx) => {
    await tx.targetSystem.update({
      where: { id: targetSystemId },
      data: {
        consecutiveSkippedRuns: { increment: 1 },
        lastSkippedAt: new Date(),
        lastSkipReason: reason,
      },
    });
    await recordEvent(tx, {
      actorUserId: null,
      action: 'provision.run.skipped',
      targetType: 'TargetSystem',
      targetId: targetSystemId,
      outcome: 'failure',
      sourceIp: null,
      payload: { reason, ...detail },
    });
  });
}

/**
 * One scheduled provisioning run.
 *
 * **A scheduled run does not start while a run is awaiting review**, and the
 * skip is recorded where somebody looks: `consecutiveSkippedRuns`,
 * `lastSkippedAt` and `lastSkipReason` on the target's own row, which the
 * targets list and the target's screen both render (Ruling P4). Without the
 * skip rule, `previewProvisionRun` would supersede the blocked run somebody
 * was asked to approve, every night, so the review screen would become a thing
 * people stop opening. Without the counter, a target that has silently skipped
 * for a fortnight looks exactly like one running cleanly.
 *
 * A run the guard refused **outright** is the exception, and it is not an
 * exception to the skip rule so much as a case that was never inside it: it is
 * superseded rather than skipped, because nobody has been asked anything about
 * it and no route can apply it. See `awaitingDecision`.
 *
 * The guard is not advisory here either. A blocked run does not apply, and
 * `autoApply` does not override it — an unattended schedule is exactly the
 * case it exists for. Note what is **not** passed to the apply: no `confirm`
 * and no `confirmedByUserId`. Ruling P25's non-confirmable verdicts include
 * "no persons hold an active contract at all" and "the target returned no
 * accounts at all", and a scheduled run must be at least as strict as a human
 * one, never less.
 */
export async function runProvisionJob(
  scheduler: Scheduler,
  provider: MasterKeyProvider,
  payload: ProvisionJobPayload,
  options: RunProvisionJobOptions = {},
): Promise<void> {
  const preview = options.preview ?? previewProvisionRun;
  const apply = options.apply ?? applyProvisionRun;
  const connectorOption =
    options.connector === undefined ? {} : { connector: options.connector };

  const decision = await withTenant(payload.tenantId, async (tx) => {
    const target = await tx.targetSystem.findUnique({
      where: { id: payload.targetSystemId },
    });
    // A target that is gone or switched off is not a target that is failing to
    // run, so neither case counts as a skip: the counter is the one signal
    // Ruling P4 leans on, and firing it for the cases nobody needs telling
    // about is how a signal stops being read.
    if (!target || !target.enabled) return { proceed: false as const };

    const inFlight = await tx.provisionRun.findFirst({
      where: {
        targetSystemId: payload.targetSystemId,
        status: { in: [...NON_TERMINAL] },
      },
      orderBy: { startedAt: 'desc' },
    });

    if (inFlight) {
      // A person asking for a run replaces a plan nobody applied; the
      // schedule does not, so the review screen is not overwritten nightly.
      //
      // A preview that proposes nothing is not a decision anybody is waiting
      // to make, and letting it hold the schedule is how a target stopped
      // running for good after an unapplied preview of zero changes.
      const emptyPreview =
        inFlight.status === 'previewed' &&
        !inFlight.requiresConfirmation &&
        (await tx.provisionAction.count({ where: { runId: inFlight.id, status: 'proposed' } })) === 0;
      const replacesPreview = inFlight.status === 'previewed' && (payload.requested === true || emptyPreview);
      const awaitingReview = awaitingDecision(inFlight) && !replacesPreview;
      // `lastProgressAt`, falling back to `startedAt` for a row written before
      // that column existed. `startedAt` alone is stamped at preview and never
      // restamped, so a run previewed at T and confirmed at T+7h entered
      // `applying` looking six hours abandoned the instant it started writing
      // to the domain controller — and the next scheduled job adopted it,
      // superseding its unreached actions while they were being written and
      // starting a second run against a half-mutated directory.
      const aliveAt = inFlight.lastProgressAt ?? inFlight.startedAt;
      const ageMs = Date.now() - aliveAt.getTime();
      // Wreckage, not work: the process that owned this run is not coming
      // back, and `previewProvisionRun` adopts it. Never for a run awaiting a
      // human decision, however old — but immediately for one refused
      // outright, which is not work in progress either and which no amount of
      // waiting turns into something a person can act on.
      const refusedOutright =
        inFlight.status === 'blocked' && !inFlight.requiresConfirmation;
      const abandoned =
        !awaitingReview && (refusedOutright || replacesPreview || ageMs >= STALE_RUN_MS);

      if (!abandoned) {
        const reason = awaitingReview
          ? `Skipped: run from ${minuteUtc(inFlight.startedAt)} is awaiting review (${inFlight.status}). Apply or cancel it.`
          : `Skipped: run from ${minuteUtc(aliveAt)} is still in progress (${inFlight.status}).`;
        oplog('warn', `provisioning run skipped: ${reason.replace(/^Skipped:\s*/, '')}`, {
          tenantId: payload.tenantId,
          targetSystemId: payload.targetSystemId,
          blockedRunId: inFlight.id,
        });
        await tx.targetSystem.update({
          where: { id: payload.targetSystemId },
          data: {
            consecutiveSkippedRuns: { increment: 1 },
            lastSkippedAt: new Date(),
            lastSkipReason: reason,
          },
        });
        await recordEvent(tx, {
          actorUserId: null,
          action: 'provision.run.skipped',
          targetType: 'TargetSystem',
          targetId: payload.targetSystemId,
          outcome: 'failure',
          sourceIp: null,
          payload: { reason, blockedRunId: inFlight.id, status: inFlight.status },
        });
        return { proceed: false as const };
      }
    }

    // A run is actually starting, so the skip streak is over -- and a removal
    // of expired access this target owed is in this run's plan, so it is no
    // longer owed (`automate/grant-expiry.ts`).
    await tx.targetSystem.update({
      where: { id: payload.targetSystemId },
      data: {
        consecutiveSkippedRuns: 0,
        lastSkippedAt: null,
        lastSkipReason: null,
        expiryRunRequestedAt: null,
      },
    });
    return { proceed: true as const, autoApply: target.autoApply };
  });

  if (!decision.proceed) return;

  /**
   * The claim runs BEFORE the plan is computed, and unconditionally.
   *
   * Linking a Syntra login to its person is maintenance of a link, not a
   * consequence of a write, and wiring it as one made it unreachable on
   * exactly the target that needs it. Both call sites used to be gated on
   * `result.applied > 0`, and `User.personId` has no other automatic writer:
   * `previewProvisionRun` reads logins with `personId: { not: null }`, so an
   * unclaimed login is invisible to the planner and `planActions` can never
   * propose `deactivate_syntra_user` for it. A leaver whose account an
   * administrator had already disabled by hand therefore plans zero actions,
   * applies nothing, is never claimed — and nothing about a departed person
   * ever changes again, so no later run produces an action either. The person
   * keeps an active Syntra login, with a Syntra-held password, permanently.
   * That is the hole `plan.ts`'s "follows the DEPARTURE, not the disable
   * write" restructuring closed one layer up, defeated one layer down.
   *
   * Here rather than after the apply, because after the apply is structurally
   * too EARLY as well as too late: Provision creates the account in the
   * target, and the Syntra `User` for it does not exist until the paired
   * source next syncs — which is what `enqueuePairedSync` below asks for. A
   * claim placed after an apply therefore always runs before the user it
   * would claim exists. Placed here it makes the login visible to this run's
   * own planner, and to every later one.
   *
   * Cost, on a target with a large user table: one `UPDATE ... FROM` and one
   * `SELECT`, both already written as single bounded statements rather than a
   * loop, and both joining `User` to `TargetAccount` on the anchor — which
   * `@@unique([tenantId, sourceId, sourceAnchor])` indexes on the user side
   * and `@@index([targetSystemId, status])` narrows on the account side, so
   * the work follows THIS target's account count and not the directory's.
   * They are two statements in a `withTenant` of their own, opened and closed
   * before the run's first transaction: nothing here is added to any existing
   * transaction budget. It is also the least loaded moment in a run — no
   * connector is open and no snapshot is held.
   *
   * Not swallowed. A claim that cannot be written is a run whose plan would be
   * computed against links it failed to establish, which is the failure this
   * whole comment is about; the job fails and pg-boss retries it.
   */
  await claimSyntraUsers(payload.tenantId, payload.targetSystemId);

  let run;
  try {
    run = await preview(payload.tenantId, provider, payload.targetSystemId, {
      ...connectorOption,
    });
  } catch (cause) {
    // The check above and the create inside `previewProvisionRun` are in
    // different transactions, so another process can start a run between them.
    // The partial unique index refuses the second one — which is correct — and
    // this records it the same loud way rather than letting an opaque Prisma
    // error fail the job and be retried into the same refusal.
    if (cause instanceof ProvisionRunInFlightError) {
      await recordSkip(payload.tenantId, payload.targetSystemId, cause.message);
      return;
    }
    throw cause;
  }

  if (decision.autoApply && run.status === 'previewed') {
    let result;
    try {
      result = await apply(payload.tenantId, provider, run.id, {
        ...connectorOption,
        ...(options.transport === undefined ? {} : { transport: options.transport }),
        ...(options.publicUrl === undefined ? {} : { publicUrl: options.publicUrl }),
      });
    } catch (cause) {
      // An emergency stop is the system working, not a job failure. Retrying
      // it would only hit the same stop, and an error in the job log is not
      // where anybody looks for "writes are paused". Recorded as a skip, which
      // is the visible, counted signal the target console already shows; the
      // preview stays reviewable.
      if (cause instanceof ExternalWritesPausedError) {
        await recordSkip(payload.tenantId, payload.targetSystemId, cause.message, {
          runId: run.id,
          stopScope: cause.scope,
        });
        return;
      }
      // A deprecated adapter release refusing new writes is the same kind of
      // answer: the system declining on purpose, visibly, until somebody moves
      // the target or records an override.
      if (cause instanceof AdapterWritesBlockedError) {
        await recordSkip(payload.tenantId, payload.targetSystemId, cause.message, { runId: run.id });
        return;
      }
      throw cause;
    }
    // Ruling P4, on the one path where nobody is watching. An unattended run
    // cannot confirm anything, so every action that requires confirmation —
    // a rename, a re-enable outside the window, a re-create of a vanished
    // account — is deferred; and a deferral nothing records is how a target
    // looks healthy while doing nothing. The actions themselves carry a
    // message and the run reaches `partially_applied` rather than `applied`;
    // this is the event that says how many, on a schedule nobody is at.
    if (result.deferred > 0) {
      await withTenant(payload.tenantId, (tx) =>
        recordEvent(tx, {
          actorUserId: null,
          action: 'provision.run.actions_deferred',
          targetType: 'ProvisionRun',
          targetId: run.id,
          outcome: 'failure',
          sourceIp: null,
          payload: {
            deferred: result.deferred,
            reason:
              'Needs confirmation. Scheduled runs do not confirm actions.',
          },
        }),
      );
    }
    if (result.applied > 0) {
      // A freshly provisioned person cannot sign in until the next directory
      // sync; this is the cheap mitigation. The claim that used to sit beside
      // this line has moved to the top of the run: it cannot see a user this
      // sync has not created yet, so gating it on a write was gating it on the
      // one thing it never depended on.
      await enqueuePairedSync(scheduler, payload.tenantId, payload.targetSystemId);
    }
  }
}

/**
 * Wires the `provision.run` queue to `runProvisionJob`.
 *
 * The transport is **not optional at this seam**. An unattended `autoApply`
 * run creates accounts, and a job registered without one seals every initial
 * password into the vault and delivers it to nobody. The scheduled path is
 * where a missing delivery goes unnoticed longest, so it is the one place the
 * option is required rather than defaulted.
 *
 * `seams` exists so a test can prove what this registration passes actually
 * arrives at the callee — the defect this programme has now seen three times
 * is a registration that wires one option and drops it at the next hop.
 * Production passes only `publicUrl` here, so the real connector and the real
 * preview and apply are used.
 */
export function registerProvisionJobs(
  scheduler: Scheduler,
  provider: MasterKeyProvider,
  transport: Transport,
  seams: Omit<RunProvisionJobOptions, 'transport'> = {},
): void {
  // Not grouped: each receipt claims its own row, and the tenant's
  // `maxConcurrentTargetOperations` cap is what limits them.
  scheduler.register<PersonProvisionPayload>(PERSON_PROVISION_JOB, payload =>
    runPersonProvision(scheduler, provider, payload, {
      transport,
      ...(seams.publicUrl === undefined ? {} : { publicUrl: seams.publicUrl }),
      ...(seams.connector ? { connector: seams.connector } : {}),
    }),
  { ...LONG_RUNNING_QUEUE, groupBy: null });
  // One job per target at a time. A second delivery while the first is still
  // previewing would otherwise find its run and record a skip.
  scheduler.register<ProvisionJobPayload>(PROVISION_JOB, (payload) =>
    runProvisionJob(scheduler, provider, payload, { ...seams, transport }),
  {
    ...LONG_RUNNING_QUEUE,
    groupBy: (payload) => scopeGroup(payload.tenantId, payload.targetSystemId),
  });
}
