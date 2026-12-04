import { withTenant, type TenantClient } from '@syntra/db';
import { oplog } from '@syntra/connectors';
import { recordEvent } from '../audit/audit-service.js';
import { automateSettings } from './catalog-service.js';
import { displayNames, enqueueOutbox, nameList, recipientsForPersons } from './notify.js';
import { grantEndText } from './duration.js';
import { IN_FORCE_GRANT_STATUSES, type ResourceType } from './types.js';

/**
 * Ending access when its time is up.
 *
 * Every grant with an end date is ended here, by the five-minute pass, within
 * five minutes of `endsAt`. Ending access used to be the nightly sweep's job,
 * and a tenant with no sweep schedule never ended a grant at all. The sweep
 * keeps what needs judgement -- leavers, audience changes -- and no longer
 * ends anything by date.
 *
 * **The hold.** An end date is set at fulfilment, not read from an import, so
 * a mass expiry is usually a real one: a cohort granted together and ending
 * together. It can also be a product whose durations were set wrong, and that
 * is the case worth a person's look. So when more than
 * `grantExpiryHoldMinimum` grants (default 25) are due in one pass AND they
 * are at least `sweepThresholdPercent` of the grants in force -- the sweep's
 * own threshold, so a tenant tunes one number for both -- the pass ends none
 * of them, records the hold, and the console raises `Grant expiry held`.
 * The absolute minimum exists because a percentage alone holds every
 * expiry in a small tenant: 1 of 8 grants is 12.5%. "End held grants" lets
 * the held ones through on the next pass.
 */

/** Why a pass is held, or null when it may go ahead. Pure. */
export function grantExpiryHoldReason(input: {
  due: number;
  inForce: number;
  minimum: number;
  thresholdPercent: number;
}): string | null {
  if (input.due <= input.minimum) return null;
  const share = input.inForce === 0 ? 100 : (input.due / input.inForce) * 100;
  if (share < input.thresholdPercent) return null;
  return `${input.due} of ${input.inForce} grants in force are past their end (${share.toFixed(1)}%, threshold ${input.thresholdPercent}% and more than ${input.minimum})`;
}

export interface GrantExpiryOutcome {
  expired: number;
  /** Grants past their end left in force by a hold. */
  held: number;
  /** Targets holding an entitlement grant this pass ended. */
  targetSystemIds: string[];
}

/** Splits a work list into transaction-sized batches. */
function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push([...items.slice(i, i + size)]);
  return out;
}

/**
 * The pass. Reads what is due, decides on the hold, ends the rest in batches.
 *
 * A superseded grant is skipped: an approved extension already replaced it,
 * and ending it would revoke at the target what the replacement still grants.
 */
export async function runGrantExpiry(
  tenantId: string,
  options: { now: Date; publicUrl: string; batchSize: number },
): Promise<GrantExpiryOutcome> {
  const { now } = options;
  const read = await withTenant(tenantId, async (tx) => ({
    settings: await automateSettings(tx),
    due: await tx.accessGrant.findMany({
      where: {
        status: { in: [...IN_FORCE_GRANT_STATUSES] },
        supersededByGrantId: null,
        endsAt: { lte: now },
      },
      select: { id: true, endsAt: true },
      orderBy: { endsAt: 'asc' },
    }),
    inForce: await tx.accessGrant.count({
      where: { status: { in: [...IN_FORCE_GRANT_STATUSES] } },
    }),
  }));

  const releasedThrough = read.settings.grantExpiryReleasedThrough;
  const released = read.due.filter(
    (g) => releasedThrough !== null && g.endsAt! <= releasedThrough,
  );
  const rest = read.due.filter((g) => !released.includes(g));
  const holdReason = grantExpiryHoldReason({
    due: rest.length,
    inForce: read.inForce,
    minimum: read.settings.grantExpiryHoldMinimum,
    thresholdPercent: read.settings.sweepThresholdPercent,
  });
  const toEnd = holdReason === null ? read.due : released;

  let expired = 0;
  const targetSystemIds = new Set<string>();
  for (const batch of chunk(toEnd.map((g) => g.id), options.batchSize)) {
    const ended = await withTenant(tenantId, (tx) =>
      expireGrants(tx, batch, now, options.publicUrl),
    );
    expired += ended.expired;
    for (const id of ended.targetSystemIds) targetSystemIds.add(id);
  }

  await withTenant(tenantId, async (tx) => {
    if (holdReason !== null) {
      const firstHold = read.settings.grantExpiryHeldAt === null;
      await tx.automateSettings.update({
        where: { tenantId },
        data: {
          grantExpiryHeldCount: rest.length,
          ...(firstHold ? { grantExpiryHeldAt: now } : {}),
        },
      });
      if (firstHold) {
        oplog('warn', `grant expiry held: ${holdReason}`, { tenantId });
        await recordEvent(tx, {
          actorUserId: null,
          action: 'automate.grant_expiry.hold',
          targetType: 'AutomateSettings',
          targetId: tenantId,
          outcome: 'failure',
          sourceIp: null,
          payload: { held: rest.length, inForce: read.inForce, reason: holdReason },
        });
      }
    } else if (read.settings.grantExpiryHeldAt !== null) {
      await tx.automateSettings.update({
        where: { tenantId },
        data: { grantExpiryHeldAt: null, grantExpiryHeldCount: null },
      });
    }
  });

  return {
    expired,
    held: holdReason === null ? 0 : rest.length,
    targetSystemIds: [...targetSystemIds],
  };
}

/**
 * "End held grants": every grant past its end now is ended by the next pass
 * without the hold check. Returns how many were held.
 */
export async function releaseHeldGrantExpiry(
  tenantId: string,
  actorUserId: string | null,
  now: Date = new Date(),
): Promise<{ released: number }> {
  return withTenant(tenantId, async (tx) => {
    const settings = await automateSettings(tx);
    const released = settings.grantExpiryHeldCount ?? 0;
    await tx.automateSettings.update({
      where: { tenantId },
      data: {
        grantExpiryReleasedThrough: now,
        grantExpiryHeldAt: null,
        grantExpiryHeldCount: null,
      },
    });
    await recordEvent(tx, {
      actorUserId,
      action: 'automate.grant_expiry.release',
      targetType: 'AutomateSettings',
      targetId: tenantId,
      outcome: 'success',
      sourceIp: null,
      payload: { released, through: now.toISOString() },
    });
    return { released };
  });
}

/**
 * Ends one batch of grants: the grant is `expired`, an application or local
 * group loses only the rows this grant wrote, a target entitlement leaves
 * desired state and its target is returned for a Provision run, and the
 * holder, the approver and the resource owner are told.
 *
 * Re-read inside the transaction and re-checked, so a grant handed back or
 * extended since the list was read is left alone.
 */
async function expireGrants(
  tx: TenantClient,
  grantIds: readonly string[],
  now: Date,
  publicUrl: string,
): Promise<{ expired: number; targetSystemIds: string[] }> {
  const grants = await tx.accessGrant.findMany({
    where: {
      id: { in: [...grantIds] },
      status: { in: [...IN_FORCE_GRANT_STATUSES] },
      supersededByGrantId: null,
      endsAt: { lte: now },
    },
  });
  if (grants.length === 0) return { expired: 0, targetSystemIds: [] };

  const names = await displayNames(tx, {
    personIds: grants.map((g) => g.subjectPersonId),
    productIds: grants.flatMap((g) => (g.productId === null ? [] : [g.productId])),
    resources: grants.map((g) => ({
      resourceType: g.resourceType as ResourceType,
      resourceId: g.resourceId,
    })),
  });
  const targetSystemIds = new Set<string>();
  const base = publicUrl.replace(/\/$/, '');

  for (const grant of grants) {
    const endsAt = grant.endsAt!;
    const reason = `Grant ended at ${endsAt.toISOString()}.`;
    await tx.accessGrant.update({
      where: { id: grant.id },
      data: { status: 'expired', statusReason: reason, endedAt: now },
    });

    let rowsRemoved = 0;
    if (grant.resourceType === 'entitlement') {
      if (grant.targetSystemId !== null) targetSystemIds.add(grant.targetSystemId);
    } else if (grant.writtenRowIds.length > 0) {
      // Only the rows THIS grant wrote, as `endGrant` does.
      const deleted =
        grant.resourceType === 'application'
          ? await tx.appAssignment.deleteMany({ where: { id: { in: grant.writtenRowIds } } })
          : await tx.groupMembership.deleteMany({ where: { id: { in: grant.writtenRowIds } } });
      rowsRemoved = deleted.count;
    }

    await recordEvent(tx, {
      actorUserId: null,
      action: 'automate.grant.expire',
      targetType: 'AccessGrant',
      targetId: grant.id,
      outcome: 'success',
      sourceIp: null,
      payload: {
        subjectPersonId: grant.subjectPersonId,
        resourceType: grant.resourceType,
        resourceId: grant.resourceId,
        reason,
        endsAt: endsAt.toISOString(),
        rowsThisGrantWrote: grant.writtenRowIds.length,
        rowsRemoved,
      },
    });

    const owner = await tx.resourceOwner.findFirst({
      where: { resourceType: grant.resourceType, resourceId: grant.resourceId },
      select: { ownerPersonId: true },
    });
    const recipients = await recipientsForPersons(tx, [
      grant.subjectPersonId,
      ...(grant.approvedByPersonId === null ? [] : [grant.approvedByPersonId]),
      ...(owner?.ownerPersonId == null ? [] : [owner.ownerPersonId]),
    ]);
    // Where a business rule still grants the same entitlement, the holder is
    // told they still hold it.
    const stillHeld =
      grant.resourceType !== 'entitlement'
        ? 0
        : await tx.accountEntitlement.count({
            where: {
              state: 'held',
              entitlementId: grant.resourceId,
              origin: 'rule',
              account: { personId: grant.subjectPersonId },
            },
          });
    const resourceName = nameList(names, [
      { resourceType: grant.resourceType as ResourceType, resourceId: grant.resourceId },
    ]);
    await enqueueOutbox(
      tx,
      recipients.map((r) => ({
        template: 'automate-expired' as const,
        to: r.email,
        vars: {
          displayName: r.displayName,
          subjectName: names.get(`person:${grant.subjectPersonId}`) ?? 'the holder',
          productName:
            (grant.productId === null ? undefined : names.get(`product:${grant.productId}`)) ??
            resourceName,
          resourceList: resourceName,
          endsAt: grantEndText({ startsAt: grant.startsAt, endsAt }),
          lastContractEnd: '',
          stillHeldNote: stillHeld > 0 ? 'You still have this through your role.' : '',
          catalogUrl: `${base}/catalog`,
        },
        requestId: null,
        userId: r.userId,
      })),
    );
  }

  return { expired: grants.length, targetSystemIds: [...targetSystemIds] };
}

/**
 * Marks each target as owing a removal run, so a run skipped because another
 * is awaiting review is queued again (`targetsOwingExpiryRun`) and the
 * console shows it until a run starts.
 */
export async function markExpiryRunRequested(
  tenantId: string,
  targetSystemIds: readonly string[],
  now: Date,
): Promise<void> {
  if (targetSystemIds.length === 0) return;
  await withTenant(tenantId, (tx) =>
    tx.targetSystem.updateMany({
      where: { id: { in: [...targetSystemIds] }, expiryRunRequestedAt: null },
      data: { expiryRunRequestedAt: now },
    }),
  );
}

/**
 * Targets still owing a removal run, and free to start one: no run on them is
 * waiting for a person to review it. A target whose run is waiting is left
 * until that run is applied or cancelled; queuing it now would only record
 * another skip.
 */
export async function targetsOwingExpiryRun(tenantId: string): Promise<string[]> {
  return withTenant(tenantId, async (tx) => {
    const owing = await tx.targetSystem.findMany({
      where: { expiryRunRequestedAt: { not: null }, enabled: true },
      select: { id: true },
    });
    if (owing.length === 0) return [];
    const waiting = await tx.provisionRun.findMany({
      where: {
        targetSystemId: { in: owing.map((t) => t.id) },
        OR: [{ status: 'previewed' }, { status: 'blocked', requiresConfirmation: true }],
      },
      select: { id: true, targetSystemId: true, status: true, requiresConfirmation: true },
    });
    const busy = new Set<string>();
    for (const run of waiting) {
      // A preview proposing nothing is not a decision anybody is waiting to
      // make; `runProvisionJob` replaces it, so it does not hold the target.
      if (run.status === 'previewed' && !run.requiresConfirmation) {
        const proposed = await tx.provisionAction.count({
          where: { runId: run.id, status: 'proposed' },
        });
        if (proposed === 0) continue;
      }
      busy.add(run.targetSystemId);
    }
    return owing.map((t) => t.id).filter((id) => !busy.has(id));
  });
}
