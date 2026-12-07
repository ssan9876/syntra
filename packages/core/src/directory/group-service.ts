import type { TenantClient } from '@syntra/db';
import { currentTenant } from '../tenant-context.js';
import { escapeLike, normalisePaging, type ListOptions } from '../list.js';

export async function createGroup(
  tx: TenantClient,
  name: string,
  description?: string,
) {
  const tenantId = await currentTenant(tx);
  return tx.group.create({
    data: { tenantId, name, description: description ?? null },
  });
}

/**
 * One page of groups, searched by name and description.
 *
 * `status` filters the same way it does for accounts. This used to say a group
 * does not have one, which was never true -- `deactivateGroup` sets it, the
 * directory screen counts inactive groups on a stat card, and a card counting
 * something no list could be filtered to was a number with nowhere to go.
 */
export async function listGroups(tx: TenantClient, opts: ListOptions = {}) {
  const { page, pageSize, skip, take } = normalisePaging(opts);
  const term = opts.search?.trim();
  const search = term ? escapeLike(term) : undefined;

  const where = {
    ...(opts.status ? { status: opts.status } : {}),
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' as const } },
            { description: { contains: search, mode: 'insensitive' as const } },
          ],
        }
      : {}),
  };

  const [rows, total] = await Promise.all([
    tx.group.findMany({
      where,
      orderBy: { name: 'asc' },
      skip,
      take,
    }),
    tx.group.count({ where }),
  ]);

  return { rows, total, page, pageSize };
}

/**
 * Deactivates a group. Its MEMBERSHIPS ARE LEFT IN PLACE.
 *
 * That is the whole reason this exists instead of a delete. A group is the
 * thing entitlements are granted to, so removing one silently revokes access
 * from everybody in it and destroys the record of who had what. A deactivated
 * group is still listed, still shows its members, and grants nothing — and it
 * can come back with its membership intact, which a deleted one cannot.
 *
 * Directory Sync already does exactly this when a group vanishes from the
 * source (`deactivate_group`), and the reasoning does not change because an
 * administrator pressed the button rather than a run.
 */
export async function deactivateGroup(
  tx: TenantClient,
  id: string,
  reason: string,
) {
  return tx.group.update({
    where: { id },
    data: { status: 'inactive', statusReason: reason },
  });
}

export async function reactivateGroup(tx: TenantClient, id: string) {
  return tx.group.update({
    where: { id },
    data: { status: 'active', statusReason: null },
  });
}

/** Idempotent: adding an existing member is not an error. */
export async function addMember(
  tx: TenantClient,
  groupId: string,
  userId: string,
): Promise<void> {
  const tenantId = await currentTenant(tx);
  await tx.groupMembership.upsert({
    where: { groupId_userId: { groupId, userId } },
    create: { tenantId, groupId, userId },
    // An explicit add of somebody the group's rule put there makes them a
    // direct member, so the rule no longer removes them. The same for a
    // member an upstream group mapping added: the row stops naming the
    // provider, and its sign-ins no longer remove it.
    update: { origin: 'direct', upstreamIdpId: null },
  });
}

export async function removeMember(
  tx: TenantClient,
  groupId: string,
  userId: string,
): Promise<number> {
  // The count, so a caller can tell a removal from a no-op and audit only the
  // first. See `revokeRole`.
  const { count } = await tx.groupMembership.deleteMany({ where: { groupId, userId } });
  return count;
}

/** Every member. For approver resolution; a screen reads `listMembersPage`. */
export async function listMembers(tx: TenantClient, groupId: string) {
  const rows = await tx.groupMembership.findMany({
    where: { groupId },
    include: { user: true },
  });
  return rows.map((r) => ({ ...r.user, membershipOrigin: r.origin }));
}

/** The provider's name on each member an upstream group mapping added. */
async function upstreamNames(
  tx: TenantClient,
  rows: ReadonlyArray<{ upstreamIdpId: string | null }>,
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((r) => (r.upstreamIdpId ? [r.upstreamIdpId] : [])))];
  if (ids.length === 0) return new Map();
  const found = await tx.upstreamIdp.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(found.map((u) => [u.id, u.name]));
}

/** One page of members, by display name. */
export async function listMembersPage(
  tx: TenantClient,
  groupId: string,
  opts: ListOptions,
) {
  const { skip, take, page, pageSize } = normalisePaging(opts);
  const [rows, total] = await Promise.all([
    tx.groupMembership.findMany({
      where: { groupId },
      include: { user: true },
      orderBy: [{ user: { displayName: 'asc' } }, { userId: 'asc' }],
      skip,
      take,
    }),
    tx.groupMembership.count({ where: { groupId } }),
  ]);
  const names = await upstreamNames(tx, rows);
  return {
    rows: rows.map((r) => ({
      ...r.user,
      membershipOrigin: r.origin,
      // The identity provider whose group mapping added them, or null.
      membershipUpstream: r.upstreamIdpId ? (names.get(r.upstreamIdpId) ?? null) : null,
    })),
    total,
    page,
    pageSize,
  };
}

/**
 * Every group the user is in, ACTIVE OR NOT.
 *
 * This answers a question of fact — where does this account sit — and the
 * answer does not change when a group is deactivated. Callers that GRANT
 * something from group membership want `listActiveGroupsForUser` below; the
 * distinction is the whole of what deactivation means, so it is two functions
 * and not a flag somebody can forget to pass.
 */
export async function listGroupsForUser(tx: TenantClient, userId: string) {
  const rows = await tx.groupMembership.findMany({
    where: { userId },
    include: { group: true },
  });
  return rows.map((r) => r.group);
}

/**
 * The groups that may still hand the user something.
 *
 * A DEACTIVATED GROUP GRANTS NOTHING. That is the promise the console makes in
 * as many words — the toggle says so, the specs say "Deactivation never
 * deletes", and the reason it is deactivate rather than delete is that the
 * record of who had what has to survive the revocation.
 *
 * It was not true. Access resolution and protocol claims both read
 * `listGroupsForUser`, which does not look at status, so deactivating a group
 * left every application it granted still resolving and its name still
 * asserted into every token — a revocation that reported success and revoked
 * nothing.
 *
 * The membership rows are untouched: the group is still listed, still shows
 * its members, and reactivating it puts the access back exactly as it was.
 */
export async function listActiveGroupsForUser(tx: TenantClient, userId: string) {
  const rows = await tx.groupMembership.findMany({
    where: { userId, group: { status: 'active' } },
    include: { group: true },
  });
  return rows.map((r) => r.group);
}
