import type { TenantClient } from '@syntra/db';
import type { PlannedAction } from './types.js';

/**
 * Revocations that only take back what an expired access grant created.
 *
 * The owner's rule: a run started to remove what an expired grant created does
 * not wait for the first-run review and is not measured against the safety
 * thresholds. Every other change in the same run still is. So the exemption
 * belongs to ACTIONS, not to runs: the guard leaves these out of its
 * arithmetic, and holds the run for anything else exactly as before.
 *
 * An action qualifies only when all of these hold:
 *
 *   - it is a `revoke_entitlement` and not a Govern revocation order, which is
 *     a different decision with its own provenance;
 *   - the account's holding of that entitlement has origin `request`, so a
 *     grant created it -- a holding a business rule made is not this
 *     exemption's to remove, and neither is one found at the target;
 *   - the newest access grant for that person and entitlement on this target
 *     is `expired`. Newest, so a grant that was handed back or revoked by an
 *     administrator, or a newer live grant, is not read through an older
 *     expired one.
 *
 * A removal caused by a rule that stopped matching therefore never qualifies,
 * whatever else expired at the same time.
 */

export interface LatestGrantFact {
  status: string;
  endsAt: Date | null;
}

export const grantKey = (personId: string, entitlementId: string): string =>
  `${personId}:${entitlementId}`;

/**
 * The newest grant per (person, entitlement) on one target, for the holdings
 * a grant created. One query, bounded by those holdings; nothing is read when
 * there are none.
 */
export async function loadLatestGrants(
  tx: TenantClient,
  targetSystemId: string,
  requestHoldings: readonly { personId: string; entitlementId: string }[],
): Promise<Map<string, LatestGrantFact>> {
  const out = new Map<string, LatestGrantFact>();
  if (requestHoldings.length === 0) return out;
  const wanted = new Set(requestHoldings.map((h) => grantKey(h.personId, h.entitlementId)));
  const rows = await tx.accessGrant.findMany({
    where: {
      targetSystemId,
      resourceType: 'entitlement',
      subjectPersonId: { in: [...new Set(requestHoldings.map((h) => h.personId))] },
      resourceId: { in: [...new Set(requestHoldings.map((h) => h.entitlementId))] },
    },
    select: { subjectPersonId: true, resourceId: true, status: true, endsAt: true },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  for (const row of rows) {
    const key = grantKey(row.subjectPersonId, row.resourceId);
    if (!wanted.has(key) || out.has(key)) continue;
    out.set(key, { status: row.status, endsAt: row.endsAt });
  }
  return out;
}

export interface GrantExpiryInput {
  actions: readonly PlannedAction[];
  /** Each account's holdings, keyed by account id. */
  holdingsByAccount: ReadonlyMap<
    string,
    readonly { entitlementId: string; origin: string }[]
  >;
  latestGrants: ReadonlyMap<string, LatestGrantFact>;
}

/** Pure. The actions in `input.actions` that are grant-expiry removals. */
export function grantExpiryRemovals(input: GrantExpiryInput): Set<PlannedAction> {
  const out = new Set<PlannedAction>();
  for (const action of input.actions) {
    if (action.actionType !== 'revoke_entitlement') continue;
    if (action.revocationOrderId !== null) continue;
    if (action.personId === null || action.accountId === null || action.entitlementId === null) {
      continue;
    }
    const holding = input.holdingsByAccount
      .get(action.accountId)
      ?.find((h) => h.entitlementId === action.entitlementId);
    if (holding?.origin !== 'request') continue;
    const latest = input.latestGrants.get(grantKey(action.personId, action.entitlementId));
    if (latest?.status !== 'expired') continue;
    out.add(action);
  }
  return out;
}

/** What the action row says, so the preview shows why it was not counted. */
export function grantExpiryMessage(endsAt: Date | null): string {
  const when = endsAt === null ? '' : ` at ${endsAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return `Access grant expired${when}. Not counted toward the thresholds.`;
}
