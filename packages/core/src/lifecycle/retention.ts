import { withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { OUTBOX_MAX_ATTEMPTS } from '../automate/jobs.js';
import { WEBHOOK_MAX_ATTEMPTS } from '../notify/webhook-retry.js';
import { readLifecyclePolicy, type LifecyclePolicy } from './policy.js';

const MS_PER_DAY = 86_400_000;
const RESOLVED = ['completed', 'cancelled', 'rejected'];

export interface RetentionReport {
  ranAt: string;
  receiptsRemoved: number;
  observationsRemoved: number;
  notificationsRemoved: number;
  simulationsRemoved: number;
  lifecycleOperationsRemoved: number;
  readinessChecksRemoved: number;
  /** Delivered or given-up webhook deliveries past `notificationRetentionDays`. */
  webhookDeliveriesRemoved: number;
  /** Delivered or given-up back-channel logout deliveries past `notificationRetentionDays`. */
  logoutDeliveriesRemoved: number;
  /** Expired or consumed WebAuthn challenges, at any age. */
  webauthnChallengesRemoved: number;
  /**
   * Always zero from this job. Audit events are immutable at the database
   * (`audit_no_delete` is a rule that turns DELETE into a no-op), so the
   * retention pass can only report how many are past the policy and eligible
   * for the documented archive-and-prune procedure, which runs as the
   * database owner and only ever removes events at or before a verified
   * checkpoint so the chain still verifies.
   */
  auditEventsRemoved: number;
  auditEventsEligible: number;
  /** Why audit events were left alone, when they were. */
  auditNote: string;
  policy: Pick<
    LifecyclePolicy,
    | 'receiptRetentionDays'
    | 'observationRetentionDays'
    | 'notificationRetentionDays'
    | 'simulationRetentionDays'
    | 'lifecycleOperationRetentionDays'
    | 'auditRetentionDays'
  >;
}

function cutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * MS_PER_DAY);
}

/**
 * Removes only what has aged past the tenant's policy AND is no longer
 * evidence for open work. The pass writes one audit event naming every
 * count, so a record's absence is itself recorded. Delivery and challenge
 * rows go first, in batches (`pruneTransientRows`), and get their own
 * `lifecycle.retention.prune` event as soon as the batches end, so they stay
 * on the record if the main transaction then fails; the rest go in one
 * transaction with the `lifecycle.retention.run` event.
 *
 * Audit events are the special case: the database refuses to delete them
 * from the application role, so this pass only counts what the policy makes
 * eligible. The archive procedure in `docs/operate.md` (Runbooks) removes events at or
 * before the latest verified checkpoint, and chain verification seeds from
 * that checkpoint's hash when the log no longer starts at sequence 1. No
 * checkpoint, nothing is eligible.
 */
export async function runLifecycleRetention(
  tenantId: string,
  now: Date = new Date(),
  options: { dryRun?: boolean; actorUserId?: string | null; batchSize?: number } = {},
): Promise<RetentionReport> {
  const dry = options.dryRun === true;
  const deliveryPolicy = await withTenant(tenantId, (tx) => readLifecyclePolicy(tx));
  const transient = emptyTransientCounts();
  try {
    await pruneTransientRows(tenantId, now, deliveryPolicy.notificationRetentionDays, transient, {
      dryRun: dry,
      batchSize: options.batchSize ?? RETENTION_BATCH,
    });
  } catch (cause) {
    // Rows already deleted by earlier batches stay deleted. Record how many.
    if (!dry) await recordPrune(tenantId, options.actorUserId ?? null, transient, cause);
    throw cause;
  }
  if (!dry && Object.values(transient).some((count) => count > 0)) {
    await recordPrune(tenantId, options.actorUserId ?? null, transient, null);
  }

  return withTenant(tenantId, async (tx) => {
    const policy = await readLifecyclePolicy(tx);
    const activeHolds = await tx.lifecycleLegalHold.findMany({
      where: { releasedAt: null }, select: { subjectType: true, subjectId: true },
    });
    // A hold on a PERSON holds every lifecycle operation about them.
    const heldPersonIds = activeHolds.filter((hold) => hold.subjectType === 'person').map((hold) => hold.subjectId);
    const heldPersonOperationIds = heldPersonIds.length === 0
      ? []
      : (await tx.lifecycleOperation.findMany({ where: { personId: { in: heldPersonIds } }, select: { id: true } })).map((op) => op.id);
    const heldOperationIds = [
      ...activeHolds.filter((hold) => hold.subjectType === 'lifecycle_operation').map((hold) => hold.subjectId),
      ...heldPersonOperationIds,
    ];
    const heldSimulationIds = activeHolds.filter((hold) => hold.subjectType === 'lifecycle_simulation').map((hold) => hold.subjectId);

    const receiptWhere = {
      updatedAt: { lt: cutoff(now, policy.receiptRetentionDays) },
      status: { in: ['applied', 'no_match'] },
      ...(heldOperationIds.length ? { requestKey: { notIn: heldOperationIds } } : {}),
      ...(heldPersonIds.length ? { personId: { notIn: heldPersonIds } } : {}),
    };
    const observationWhere = {
      observedAt: { lt: cutoff(now, policy.observationRetentionDays) },
      step: { operation: { status: { in: RESOLVED } } },
      ...(heldOperationIds.length ? { step: { operation: { id: { notIn: heldOperationIds }, status: { in: RESOLVED } } } } : {}),
    };
    const notificationWhere = {
      createdAt: { lt: cutoff(now, policy.notificationRetentionDays) },
      OR: [{ sentAt: { not: null } }, { attempts: { gte: OUTBOX_MAX_ATTEMPTS } }],
      ...(heldOperationIds.length ? { requestId: { notIn: heldOperationIds } } : {}),
    };
    const simulationWhere = {
      OR: [
        { createdAt: { lt: cutoff(now, policy.simulationRetentionDays) } },
        { expiresAt: { lt: now } },
      ],
      ...(heldSimulationIds.length ? { id: { notIn: heldSimulationIds } } : {}),
      // NOT IN over a nullable column would also keep every simulation that
      // names nobody, so the person condition allows NULL explicitly.
      ...(heldPersonIds.length ? { AND: [{ OR: [{ personId: null }, { personId: { notIn: heldPersonIds } }] }] } : {}),
    };
    // Deleting this row releases its tenant-scoped idempotency key. That is
    // allowed only for resolved work past the separately visible policy; an
    // unresolved row is the durable receipt that makes a retried HR delivery
    // safe and must never be aged out.
    const lifecycleOperationWhere = {
      updatedAt: { lt: cutoff(now, policy.lifecycleOperationRetentionDays) },
      status: { in: RESOLVED },
      ...(heldOperationIds.length ? { id: { notIn: heldOperationIds } } : {}),
    };

    const staleReadiness = await staleReadinessCheckIds(tx, cutoff(now, policy.receiptRetentionDays));

    const counts = dry
      ? {
          receipts: await tx.personProvisionReceipt.count({ where: receiptWhere }),
          observations: await tx.lifecycleObservation.count({ where: observationWhere }),
          notifications: await tx.notificationOutbox.count({ where: notificationWhere }),
          simulations: await tx.lifecycleSimulation.count({ where: simulationWhere }),
          operations: await tx.lifecycleOperation.count({ where: lifecycleOperationWhere }),
          readiness: staleReadiness.length,
        }
      : {
          receipts: (await tx.personProvisionReceipt.deleteMany({ where: receiptWhere })).count,
          observations: (await tx.lifecycleObservation.deleteMany({ where: observationWhere })).count,
          notifications: (await tx.notificationOutbox.deleteMany({ where: notificationWhere })).count,
          simulations: (await tx.lifecycleSimulation.deleteMany({ where: simulationWhere })).count,
          operations: (await tx.lifecycleOperation.deleteMany({ where: lifecycleOperationWhere })).count,
          readiness:
            staleReadiness.length === 0
              ? 0
              : (await tx.connectionReadinessCheck.deleteMany({ where: { id: { in: staleReadiness } } })).count,
        };

    let auditEventsEligible = 0;
    let auditNote: string;
    if (policy.auditRetentionDays === null) {
      auditNote = 'audit retention is not configured; nothing is eligible';
    } else {
      const checkpoint = await tx.auditCheckpoint.findFirst({ orderBy: { sequence: 'desc' } });
      if (!checkpoint) {
        auditNote = 'no verified audit checkpoint yet, so no audit events are eligible';
      } else {
        auditEventsEligible = await tx.auditEvent.count({
          where: {
            occurredAt: { lt: cutoff(now, policy.auditRetentionDays) },
            sequence: { lte: checkpoint.sequence },
          },
        });
        auditNote = `${auditEventsEligible} audit events at or before checkpoint sequence ${checkpoint.sequence} are past the retention period. Archive them with the database-owner procedure.`;
      }
    }

    const report: RetentionReport = {
      ranAt: now.toISOString(),
      receiptsRemoved: counts.receipts,
      observationsRemoved: counts.observations,
      notificationsRemoved: counts.notifications,
      simulationsRemoved: counts.simulations,
      lifecycleOperationsRemoved: counts.operations,
      readinessChecksRemoved: counts.readiness,
      webhookDeliveriesRemoved: transient.webhookDeliveries,
      logoutDeliveriesRemoved: transient.logoutDeliveries,
      webauthnChallengesRemoved: transient.webauthnChallenges,
      auditEventsRemoved: 0,
      auditEventsEligible,
      auditNote,
      policy: {
        receiptRetentionDays: policy.receiptRetentionDays,
        observationRetentionDays: policy.observationRetentionDays,
        notificationRetentionDays: policy.notificationRetentionDays,
        simulationRetentionDays: policy.simulationRetentionDays,
        lifecycleOperationRetentionDays: policy.lifecycleOperationRetentionDays,
        auditRetentionDays: policy.auditRetentionDays,
      },
    };
    if (!dry) {
      await recordEvent(tx, {
        actorUserId: options.actorUserId ?? null,
        action: 'lifecycle.retention.run',
        targetType: 'Tenant',
        targetId: tenantId,
        outcome: 'success',
        sourceIp: null,
        payload: { ...report },
      });
    }
    return report;
  });
}

/** Rows per delete statement, each in its own transaction. */
export const RETENTION_BATCH = 1_000;

interface TransientCounts {
  webhookDeliveries: number;
  logoutDeliveries: number;
  webauthnChallenges: number;
}

function emptyTransientCounts(): TransientCounts {
  return { webhookDeliveries: 0, logoutDeliveries: 0, webauthnChallenges: 0 };
}

/**
 * The audit event for the batched deletes: the counts actually removed, and on
 * a failed batch, `failure` with the error. Written only when something was
 * removed or a batch failed; the pass's own event records the zero case.
 */
async function recordPrune(
  tenantId: string,
  actorUserId: string | null,
  counts: TransientCounts,
  cause: unknown,
): Promise<void> {
  await withTenant(tenantId, (tx) =>
    recordEvent(tx, {
      actorUserId,
      action: 'lifecycle.retention.prune',
      targetType: 'Tenant',
      targetId: tenantId,
      outcome: cause === null ? 'success' : 'failure',
      sourceIp: null,
      payload: {
        webhookDeliveriesRemoved: counts.webhookDeliveries,
        logoutDeliveriesRemoved: counts.logoutDeliveries,
        webauthnChallengesRemoved: counts.webauthnChallenges,
        ...(cause === null ? {} : { error: cause instanceof Error ? cause.message : String(cause) }),
      },
    }),
  );
}

/**
 * Delivery and challenge rows that are finished with: webhook and back-channel
 * logout deliveries once delivered or given up and older than
 * `notificationRetentionDays`, and WebAuthn challenges once expired or
 * consumed. These tables grow with every event and sign-in, so they are
 * deleted in batches of short transactions rather than in the pass's own
 * transaction, which would hold every deleted row's lock until the pass ends.
 */
async function pruneTransientRows(
  tenantId: string,
  now: Date,
  notificationRetentionDays: number,
  counts: TransientCounts,
  options: { dryRun: boolean; batchSize: number },
): Promise<void> {
  const finishedDelivery = {
    createdAt: { lt: cutoff(now, notificationRetentionDays) },
    OR: [{ deliveredAt: { not: null } }, { attempts: { gte: WEBHOOK_MAX_ATTEMPTS } }],
  };
  // A live challenge is unconsumed and unexpired; `consumeChallenge` treats a
  // missing row and an expired one alike.
  const deadChallenge = { OR: [{ consumedAt: { not: null } }, { expiresAt: { lte: now } }] };

  if (options.dryRun) {
    await withTenant(tenantId, async (tx) => {
      counts.webhookDeliveries = await tx.webhookDelivery.count({ where: finishedDelivery });
      counts.logoutDeliveries = await tx.logoutDelivery.count({ where: finishedDelivery });
      counts.webauthnChallenges = await tx.webAuthnChallenge.count({ where: deadChallenge });
    });
    return;
  }

  const take = options.batchSize;
  const select = { id: true } as const;
  await deleteInBatches(tenantId, take, counts, 'webhookDeliveries', async (tx) => {
    const ids = (await tx.webhookDelivery.findMany({ where: finishedDelivery, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.webhookDelivery.deleteMany({ where: { id: { in: ids } } })).count;
  });
  await deleteInBatches(tenantId, take, counts, 'logoutDeliveries', async (tx) => {
    const ids = (await tx.logoutDelivery.findMany({ where: finishedDelivery, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.logoutDelivery.deleteMany({ where: { id: { in: ids } } })).count;
  });
  await deleteInBatches(tenantId, take, counts, 'webauthnChallenges', async (tx) => {
    const ids = (await tx.webAuthnChallenge.findMany({ where: deadChallenge, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.webAuthnChallenge.deleteMany({ where: { id: { in: ids } } })).count;
  });
}

/**
 * Runs `deleteBatch` in fresh transactions until a batch removes fewer than
 * `batchSize` rows, adding each committed batch to `counts[key]` as it goes so
 * a later failure still knows what was removed.
 */
async function deleteInBatches(
  tenantId: string,
  batchSize: number,
  counts: TransientCounts,
  key: keyof TransientCounts,
  deleteBatch: (tx: TenantClient) => Promise<number>,
): Promise<void> {
  for (;;) {
    const count = await withTenant(tenantId, deleteBatch);
    counts[key] += count;
    if (count < batchSize) return;
  }
}

/** Every readiness check older than the cutoff except the newest per system, which is current evidence. */
async function staleReadinessCheckIds(tx: TenantClient, before: Date): Promise<string[]> {
  const old = await tx.connectionReadinessCheck.findMany({
    where: { checkedAt: { lt: before } },
    select: { id: true, systemKind: true, systemId: true, checkedAt: true },
  });
  if (old.length === 0) return [];
  const newest = await tx.connectionReadinessCheck.groupBy({
    by: ['systemKind', 'systemId'],
    _max: { checkedAt: true },
  });
  const keep = new Set(newest.map((row) => `${row.systemKind}:${row.systemId}:${row._max.checkedAt?.toISOString()}`));
  return old
    .filter((row) => !keep.has(`${row.systemKind}:${row.systemId}:${row.checkedAt.toISOString()}`))
    .map((row) => row.id);
}
