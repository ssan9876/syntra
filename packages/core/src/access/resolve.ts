import type { TenantClient } from '@syntra/db';
import { listActiveGroupsForUser } from '../directory/group-service.js';
import { effectiveOrgUnitForUser } from './effective-org-unit.js';

/** A tree deep enough to hit this is a cycle, not an organization. */
const MAX_ORG_UNIT_DEPTH = 64;

/**
 * The ACTIVE org units that may grant to this user: the one they sit in and
 * every unit above it, minus any that have been deactivated.
 *
 * An assignment made on Head Office reaches everyone under it; that is what
 * makes the tree worth having. It does not reach downwards: a grant to Care
 * does not follow the user up to Head Office.
 *
 * The depth cap and the seen-set are not paranoia — parentId is a self-relation
 * with no database-level acyclicity check, and a cycle introduced by a bad
 * import would otherwise hang every sign-in.
 */
async function orgUnitChain(tx: TenantClient, orgUnitId: string | null): Promise<string[]> {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current = orgUnitId;

  for (let depth = 0; current && depth < MAX_ORG_UNIT_DEPTH; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    const row = await tx.orgUnit.findUnique({
      where: { id: current },
      select: { parentId: true, status: true },
    });
    // A DEACTIVATED UNIT GRANTS NOTHING, but it is still a link in the chain:
    // walking stops contributing this unit and carries on upwards. A user in a
    // closed department is still under the division above it, and an
    // assignment made there has to keep reaching them — dropping out of the
    // walk here would revoke access nobody deactivated.
    if (row?.status === 'active') chain.push(current);
    current = row?.parentId ?? null;
  }

  return chain;
}

/**
 * Every application the user resolves to, by any path.
 *
 * A union of three sets: assignments naming the user, assignments naming an
 * ACTIVE group they belong to, and assignments naming their org unit or one
 * above it. A retired application is excluded; a hidden one is not, because
 * hidden means "no tile", not "no access".
 *
 * "Their org unit" is the EFFECTIVE one — the login's own, else the linked
 * person's (`effectiveOrgUnit`). Reading only `User.orgUnitId` made an
 * assignment on a unit reach nobody on an install where people are placed in
 * units and logins are not, which is the normal shape of one: placement is a
 * property of the person, and nobody sets a unit twice.
 */
export async function resolveApplicationIdsForUser(
  tx: TenantClient,
  userId: string,
): Promise<Set<string>> {
  // ACTIVE groups only. A deactivated group grants nothing — see
  // `listActiveGroupsForUser`, and `orgUnitChain` above for the same rule
  // applied to the tree.
  const groups = await listActiveGroupsForUser(tx, userId);
  const unit = await effectiveOrgUnitForUser(tx, userId);
  const orgUnitIds = await orgUnitChain(tx, unit?.orgUnitId ?? null);

  const rows = await tx.appAssignment.findMany({
    where: {
      application: { status: 'active' },
      OR: [
        { userId },
        ...(groups.length > 0 ? [{ groupId: { in: groups.map((g) => g.id) } }] : []),
        ...(orgUnitIds.length > 0 ? [{ orgUnitId: { in: orgUnitIds } }] : []),
      ],
    },
    select: { applicationId: true },
  });

  return new Set(rows.map((row) => row.applicationId));
}

/** The tiles for the portal: resolved, visible, and ordered by name. */
export async function resolveApplicationsForUser(tx: TenantClient, userId: string) {
  const ids = await resolveApplicationIdsForUser(tx, userId);
  if (ids.size === 0) return [];

  return tx.application.findMany({
    where: { id: { in: [...ids] }, visibility: 'assigned' },
    orderBy: { name: 'asc' },
    // A tile needs the logo's URL, not its bytes. See `APPLICATION_OMIT`.
    omit: { iconImage: true },
  });
}

/**
 * The assignment rows that give this user one application, by the same three
 * paths as `resolveApplicationIdsForUser`. Empty when the application is
 * retired or nothing assigns it. SSH certificates read it to find out whether
 * an access grant's end limits the access.
 */
export async function applicableAssignments(
  tx: TenantClient,
  userId: string,
  applicationId: string,
): Promise<{ id: string; subjectType: string; groupId: string | null }[]> {
  const groups = await listActiveGroupsForUser(tx, userId);
  const unit = await effectiveOrgUnitForUser(tx, userId);
  const orgUnitIds = await orgUnitChain(tx, unit?.orgUnitId ?? null);
  return tx.appAssignment.findMany({
    where: {
      applicationId,
      application: { status: 'active' },
      OR: [
        { userId },
        ...(groups.length > 0 ? [{ groupId: { in: groups.map((g) => g.id) } }] : []),
        ...(orgUnitIds.length > 0 ? [{ orgUnitId: { in: orgUnitIds } }] : []),
      ],
    },
    select: { id: true, subjectType: true, groupId: true },
  });
}

export async function isApplicationAssigned(
  tx: TenantClient,
  userId: string,
  applicationId: string,
): Promise<boolean> {
  const ids = await resolveApplicationIdsForUser(tx, userId);
  return ids.has(applicationId);
}
