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
  /** Step-up attempts consumed, or expired for over a day. */
  authAttemptsRemoved: number;
  /** Upstream sign-in requests consumed, or expired for over a day, with their PKCE verifier secrets. */
  federationRequestsRemoved: number;
  /** Parked SAML AuthnRequests consumed, or expired for over a day. */
  samlAuthnRequestsRemoved: number;
  /** OIDC authorization decisions consumed, or expired for over a day. */
  authorizationDecisionsRemoved: number;
  /** SAML SSO sessions that were ended, or whose Syntra session is revoked, expired or gone. */
  samlSsoSessionsRemoved: number;
  /** Browser SAML sign-outs (`SamlLogoutChain`) expired for over a day. */
  samlLogoutChainsRemoved: number;
  /** OIDC artifacts (codes, tokens, grants, interactions) past their expiry. */
  oidcArtifactsRemoved: number;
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
      authAttemptsRemoved: transient.authAttempts,
      federationRequestsRemoved: transient.federationRequests,
      samlAuthnRequestsRemoved: transient.samlAuthnRequests,
      authorizationDecisionsRemoved: transient.authorizationDecisions,
      samlSsoSessionsRemoved: transient.samlSsoSessions,
      samlLogoutChainsRemoved: transient.samlLogoutChains,
      oidcArtifactsRemoved: transient.oidcArtifacts,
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

/**
 * How long an expired, never-consumed protocol row is kept. Consumers check
 * expiry when they read a row but not always again when they spend it (a
 * parked SAML request is read before the sign-in and spent after it), so a
 * row is left for a day past its expiry rather than deleted under a sign-in
 * still in flight.
 */
export const PROTOCOL_EXPIRY_GRACE_MS = MS_PER_DAY;

interface TransientCounts {
  webhookDeliveries: number;
  logoutDeliveries: number;
  webauthnChallenges: number;
  authAttempts: number;
  federationRequests: number;
  samlAuthnRequests: number;
  authorizationDecisions: number;
  samlSsoSessions: number;
  samlLogoutChains: number;
  oidcArtifacts: number;
}

function emptyTransientCounts(): TransientCounts {
  return {
    webhookDeliveries: 0,
    logoutDeliveries: 0,
    webauthnChallenges: 0,
    authAttempts: 0,
    federationRequests: 0,
    samlAuthnRequests: 0,
    authorizationDecisions: 0,
    samlSsoSessions: 0,
    samlLogoutChains: 0,
    oidcArtifacts: 0,
  };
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
        ...Object.fromEntries(Object.entries(counts).map(([key, count]) => [`${key}Removed`, count])),
        ...(cause === null ? {} : { error: cause instanceof Error ? cause.message : String(cause) }),
      },
    }),
  );
}

/**
 * Delivery and protocol rows that are finished with: webhook and back-channel
 * logout deliveries once delivered or given up and older than
 * `notificationRetentionDays`; WebAuthn challenges once expired or consumed;
 * step-up attempts, federation requests, parked SAML requests and OIDC
 * authorization decisions once consumed or a day past expiry; and SAML SSO
 * sessions once ended or once their Syntra session is dead; and OIDC
 * artifacts once expired. These tables grow with every event and sign-in, so they are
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
  // Every reader of these four filters on `consumedAt: null` and a future
  // `expiresAt`, so a consumed or long-expired row is never read again.
  const spent = {
    OR: [
      { consumedAt: { not: null } },
      { expiresAt: { lt: new Date(now.getTime() - PROTOCOL_EXPIRY_GRACE_MS) } },
    ],
  };
  const endedSso = { endedAt: { not: null } };
  // A sign-out chain is read only before `expiresAt`; the day of grace keeps
  // it for a browser still on its last page.
  const oldChain = { expiresAt: { lt: new Date(now.getTime() - PROTOCOL_EXPIRY_GRACE_MS) } };
  // `artifactFind` already treats an expired artifact as absent. A consumed,
  // unexpired one stays: oidc-provider reads `consumed` to detect code replay.
  const expiredArtifact = { expiresAt: { lt: now } };

  if (options.dryRun) {
    await withTenant(tenantId, async (tx) => {
      counts.webhookDeliveries = await tx.webhookDelivery.count({ where: finishedDelivery });
      counts.logoutDeliveries = await tx.logoutDelivery.count({ where: finishedDelivery });
      counts.webauthnChallenges = await tx.webAuthnChallenge.count({ where: deadChallenge });
      counts.authAttempts = await tx.authAttempt.count({ where: spent });
      counts.federationRequests = await tx.federationRequest.count({ where: spent });
      counts.samlAuthnRequests = await tx.samlAuthnRequest.count({ where: spent });
      counts.authorizationDecisions = await tx.authorizationDecision.count({ where: spent });
      counts.samlSsoSessions = await tx.samlSsoSession.count({ where: endedSso });
      counts.samlLogoutChains = await tx.samlLogoutChain.count({ where: oldChain });
      counts.oidcArtifacts = await tx.oidcArtifact.count({ where: expiredArtifact });
    });
    await pruneOrphanedSsoSessions(tenantId, now, counts, options);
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
  await deleteInBatches(tenantId, take, counts, 'authAttempts', async (tx) => {
    const ids = (await tx.authAttempt.findMany({ where: spent, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.authAttempt.deleteMany({ where: { id: { in: ids } } })).count;
  });
  await deleteInBatches(tenantId, take, counts, 'federationRequests', async (tx) => {
    const rows = await tx.federationRequest.findMany({ where: spent, select: { id: true, verifierName: true }, take });
    if (rows.length === 0) return 0;
    // `takeFederationRequest` deletes the verifier when it spends the request;
    // one that expired unspent still has its secret.
    const names = rows.flatMap((r) => (r.verifierName ? [r.verifierName] : []));
    if (names.length > 0) await tx.secret.deleteMany({ where: { name: { in: names } } });
    return (await tx.federationRequest.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } })).count;
  });
  await deleteInBatches(tenantId, take, counts, 'samlAuthnRequests', async (tx) => {
    const ids = (await tx.samlAuthnRequest.findMany({ where: spent, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.samlAuthnRequest.deleteMany({ where: { id: { in: ids } } })).count;
  });
  await deleteInBatches(tenantId, take, counts, 'authorizationDecisions', async (tx) => {
    const ids = (await tx.authorizationDecision.findMany({ where: spent, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.authorizationDecision.deleteMany({ where: { id: { in: ids } } })).count;
  });
  await deleteInBatches(tenantId, take, counts, 'samlSsoSessions', async (tx) => {
    const ids = (await tx.samlSsoSession.findMany({ where: endedSso, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.samlSsoSession.deleteMany({ where: { id: { in: ids } } })).count;
  });
  await pruneOrphanedSsoSessions(tenantId, now, counts, options);
  await deleteInBatches(tenantId, take, counts, 'samlLogoutChains', async (tx) => {
    const ids = (await tx.samlLogoutChain.findMany({ where: oldChain, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.samlLogoutChain.deleteMany({ where: { id: { in: ids } } })).count;
  });
  await deleteInBatches(tenantId, take, counts, 'oidcArtifacts', async (tx) => {
    const ids = (await tx.oidcArtifact.findMany({ where: expiredArtifact, select, take })).map((r) => r.id);
    return ids.length === 0 ? 0 : (await tx.oidcArtifact.deleteMany({ where: { id: { in: ids } } })).count;
  });
}

/**
 * Unended SAML SSO sessions whose Syntra session is revoked, past its absolute
 * expiry, or deleted. Only a SAML single logout sets `endedAt`, so every other
 * sign-out leaves its rows open. There is no relation to `Session` to filter
 * on, so the open rows are walked by id in keyset pages, each page in its own
 * transaction, adding what each page removes (or, dry, finds) to
 * `counts.samlSsoSessions`.
 */
async function pruneOrphanedSsoSessions(
  tenantId: string,
  now: Date,
  counts: TransientCounts,
  options: { dryRun: boolean; batchSize: number },
): Promise<void> {
  let after: string | undefined;
  for (;;) {
    const page = await withTenant(tenantId, async (tx) => {
      const rows = await tx.samlSsoSession.findMany({
        where: { endedAt: null, ...(after ? { id: { gt: after } } : {}) },
        select: { id: true, sessionId: true },
        orderBy: { id: 'asc' },
        take: options.batchSize,
      });
      if (rows.length === 0) return { size: 0, last: after, dead: 0 };
      const live = await tx.session.findMany({
        where: {
          id: { in: [...new Set(rows.map((r) => r.sessionId))] },
          revokedAt: null,
          absoluteExpiresAt: { gt: now },
        },
        select: { id: true },
      });
      const liveIds = new Set(live.map((l) => l.id));
      const dead = rows.filter((r) => !liveIds.has(r.sessionId)).map((r) => r.id);
      const removed =
        options.dryRun || dead.length === 0
          ? dead.length
          : (await tx.samlSsoSession.deleteMany({ where: { id: { in: dead }, endedAt: null } })).count;
      return { size: rows.length, last: rows[rows.length - 1]!.id, dead: removed };
    });
    counts.samlSsoSessions += page.dead;
    if (page.size < options.batchSize) return;
    after = page.last;
  }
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
