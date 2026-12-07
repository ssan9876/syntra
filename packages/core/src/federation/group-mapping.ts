import { withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { currentTenant } from '../tenant-context.js';
import type { UpstreamIdpRecord } from './upstream-service.js';

/**
 * GROUPS AN UPSTREAM ASSERTS, MAPPED TO SYNTRA GROUPS.
 *
 * A group the upstream names grants nothing by itself. An administrator maps
 * one asserted value to one Syntra group, and from then on a sign-in through
 * that upstream keeps the person's membership of the mapped groups in step
 * with what the upstream asserts.
 *
 * **What a mapping may touch is marked on the row.** A membership it adds has
 * `origin = 'upstream'` and names the provider. Those are the only rows a
 * sign-in or a removed mapping ever deletes. A person an administrator added
 * by hand, a group rule added, or another provider added keeps that
 * membership whatever this upstream says -- and is not re-labelled as this
 * upstream's, so it also survives the upstream dropping the group later.
 *
 * **Absent means not asserted.** A sign-in whose token or assertion carries no
 * groups removes every membership this upstream's mappings gave that person.
 * Several providers leave the claim out when a person is in no group; reading
 * that as "unchanged" would keep access the upstream has withdrawn.
 */

export interface UpstreamGroupMappingRecord {
  id: string;
  /** The group name or id exactly as the upstream sends it. */
  value: string;
  groupId: string;
  groupName: string;
  groupStatus: string;
}

export class UpstreamGroupMappingError extends Error {
  constructor(
    readonly code: 'unknown-group' | 'source-owned-group',
    /** Position in the request's `mappings`, for the problem's path. */
    readonly index: number,
    message: string,
  ) {
    super(message);
    this.name = 'UpstreamGroupMappingError';
  }
}

export async function listUpstreamGroupMappings(
  tx: TenantClient,
  upstreamIdpId: string,
): Promise<UpstreamGroupMappingRecord[]> {
  const rows = await tx.upstreamGroupMapping.findMany({
    where: { upstreamIdpId },
    include: { group: { select: { name: true, status: true } } },
    orderBy: [{ value: 'asc' }, { groupId: 'asc' }],
  });
  return rows.map((row) => ({
    id: row.id,
    value: row.value,
    groupId: row.groupId,
    groupName: row.group.name,
    groupStatus: row.group.status,
  }));
}

export interface GroupMappingActor {
  userId: string | null;
  sourceIp: string | null;
}

export interface ReplaceGroupMappingsResult {
  mappings: UpstreamGroupMappingRecord[];
  added: number;
  removed: number;
  /** Memberships deleted because their group is no longer mapped at all. */
  membershipsRemoved: number;
}

/**
 * Replaces every mapping of one upstream, and audits what changed.
 *
 * A group that is no longer mapped by this upstream loses the memberships the
 * upstream gave, here and now: waiting for each person's next sign-in would
 * leave access standing that nothing vouches for any more. A group that is
 * still mapped under another value keeps them, because which value a member
 * was asserted is only known at their sign-in.
 *
 * Refuses a group synced from a directory source. The source owns that
 * group's membership, and its next run would remove whoever was added here.
 */
export async function replaceUpstreamGroupMappings(
  tx: TenantClient,
  upstream: Pick<UpstreamIdpRecord, 'id' | 'name'>,
  input: ReadonlyArray<{ value: string; groupId: string }>,
  actor: GroupMappingActor,
): Promise<ReplaceGroupMappingsResult> {
  const tenantId = await currentTenant(tx);

  // One row per (value, group): a pair listed twice is one mapping.
  const wanted = new Map<string, { value: string; groupId: string; index: number }>();
  input.forEach((entry, index) => {
    const value = entry.value.trim();
    const key = `${entry.groupId}\u0000${value}`;
    if (!wanted.has(key)) wanted.set(key, { value, groupId: entry.groupId, index });
  });

  // Read under row-level security, so a group of another tenant is unknown.
  const groups = await tx.group.findMany({
    where: { id: { in: [...new Set([...wanted.values()].map((w) => w.groupId))] } },
    select: { id: true, name: true, sourceId: true },
  });
  const groupById = new Map(groups.map((group) => [group.id, group]));
  for (const entry of wanted.values()) {
    const group = groupById.get(entry.groupId);
    if (!group) {
      throw new UpstreamGroupMappingError('unknown-group', entry.index, 'Group not found.');
    }
    if (group.sourceId !== null) {
      throw new UpstreamGroupMappingError(
        'source-owned-group',
        entry.index,
        `Group "${group.name}" is synced from a directory source. Choose a group that is not.`,
      );
    }
  }

  const existing = await tx.upstreamGroupMapping.findMany({
    where: { upstreamIdpId: upstream.id },
    include: { group: { select: { name: true } } },
  });
  const existingKeys = new Set(existing.map((row) => `${row.groupId}\u0000${row.value}`));
  const toRemove = existing.filter((row) => !wanted.has(`${row.groupId}\u0000${row.value}`));
  const toAdd = [...wanted.entries()]
    .filter(([key]) => !existingKeys.has(key))
    .map(([, entry]) => entry);

  if (toRemove.length > 0) {
    await tx.upstreamGroupMapping.deleteMany({
      where: { id: { in: toRemove.map((row) => row.id) } },
    });
  }
  if (toAdd.length > 0) {
    await tx.upstreamGroupMapping.createMany({
      data: toAdd.map((entry) => ({
        tenantId,
        upstreamIdpId: upstream.id,
        value: entry.value,
        groupId: entry.groupId,
      })),
    });
  }

  const stillMapped = new Set([...wanted.values()].map((entry) => entry.groupId));
  const unmapped = [...new Set(toRemove.map((row) => row.groupId))].filter(
    (groupId) => !stillMapped.has(groupId),
  );
  const membershipsRemoved = await removeUpstreamMemberships(tx, upstream, unmapped, actor, 'mapping_removed');

  if (toAdd.length > 0 || toRemove.length > 0) {
    await recordEvent(tx, {
      actorUserId: actor.userId,
      action: 'access.upstream_group_mappings_changed',
      targetType: 'UpstreamIdp',
      targetId: upstream.id,
      outcome: 'success',
      sourceIp: actor.sourceIp,
      payload: {
        upstream: upstream.name,
        added: toAdd.map((entry) => ({
          value: entry.value,
          groupId: entry.groupId,
          group: groupById.get(entry.groupId)?.name ?? null,
        })),
        removed: toRemove.map((row) => ({
          value: row.value,
          groupId: row.groupId,
          group: row.group.name,
        })),
        membershipsRemoved,
      },
    });
  }

  return {
    mappings: await listUpstreamGroupMappings(tx, upstream.id),
    added: toAdd.length,
    removed: toRemove.length,
    membershipsRemoved,
  };
}

/**
 * Deletes the memberships this upstream gave in the named groups (every group
 * when `groupIds` is null), one audit event per group naming who was removed.
 * Returns how many went. Rows of any other origin are not matched.
 */
export async function removeUpstreamMemberships(
  tx: TenantClient,
  upstream: Pick<UpstreamIdpRecord, 'id' | 'name'>,
  groupIds: readonly string[] | null,
  actor: GroupMappingActor,
  reason: 'mapping_removed' | 'upstream_deleted',
): Promise<number> {
  if (groupIds !== null && groupIds.length === 0) return 0;
  const rows = await tx.groupMembership.findMany({
    where: {
      origin: 'upstream',
      upstreamIdpId: upstream.id,
      ...(groupIds === null ? {} : { groupId: { in: [...groupIds] } }),
    },
    select: { id: true, groupId: true, userId: true, group: { select: { name: true } } },
  });
  if (rows.length === 0) return 0;

  await tx.groupMembership.deleteMany({
    where: { id: { in: rows.map((row) => row.id) }, origin: 'upstream', upstreamIdpId: upstream.id },
  });

  const byGroup = new Map<string, { name: string; userIds: string[] }>();
  for (const row of rows) {
    const entry = byGroup.get(row.groupId) ?? { name: row.group.name, userIds: [] };
    entry.userIds.push(row.userId);
    byGroup.set(row.groupId, entry);
  }
  for (const [groupId, entry] of byGroup) {
    await recordEvent(tx, {
      actorUserId: actor.userId,
      action: 'federation.group_members_removed',
      targetType: 'Group',
      targetId: groupId,
      outcome: 'success',
      sourceIp: actor.sourceIp,
      payload: {
        group: entry.name,
        upstreamIdpId: upstream.id,
        upstream: upstream.name,
        reason,
        count: entry.userIds.length,
        userIds: entry.userIds.sort(),
      },
    });
  }
  return rows.length;
}

export interface GroupSyncResult {
  /** Group ids the person was added to. */
  added: string[];
  /** Group ids the person was removed from. */
  removed: string[];
}

/**
 * Brings one person's mapped memberships in step with what the upstream
 * asserted at this sign-in. Runs before `authorize()`, so a policy rule on
 * group membership sees the result.
 *
 * - **Added:** a mapped group the upstream asserted and the person is not in.
 * - **Removed:** a membership this upstream gave (`origin = 'upstream'`, this
 *   provider) whose group the upstream no longer asserts, or that is no
 *   longer mapped.
 * - **Left alone:** every other membership, including one of a mapped group
 *   that came from an administrator, a rule or another provider.
 *
 * A group that has become source-owned since it was mapped is skipped on add:
 * the source owns its membership. A deactivated group, and a deactivated
 * account, gain no membership here; a membership the upstream withdrew is
 * still removed.
 *
 * Each change is one audit event on the group. Database only.
 */
export async function syncUpstreamGroups(
  tenantId: string,
  upstream: Pick<UpstreamIdpRecord, 'id' | 'name'>,
  userId: string,
  asserted: readonly string[],
  sourceIp: string | null,
): Promise<GroupSyncResult> {
  return withTenant(tenantId, async (tx): Promise<GroupSyncResult> => {
    const [mappings, memberships] = await Promise.all([
      tx.upstreamGroupMapping.findMany({
        where: { upstreamIdpId: upstream.id },
        include: { group: { select: { id: true, name: true, sourceId: true, status: true } } },
      }),
      tx.groupMembership.findMany({
        where: { userId },
        select: {
          id: true,
          groupId: true,
          origin: true,
          upstreamIdpId: true,
          group: { select: { name: true } },
        },
      }),
    ]);

    const managed = memberships.filter(
      (m) => m.origin === 'upstream' && m.upstreamIdpId === upstream.id,
    );
    // Nothing mapped and nothing to take back: the common case, and no user
    // lookup or write for it.
    if (mappings.length === 0 && managed.length === 0) return { added: [], removed: [] };

    const assertedSet = new Set(asserted);
    // Groups the upstream still vouches for, whatever their state: a
    // membership in one of them is not withdrawn.
    const vouched = new Set<string>();
    // group id -> the asserted values that mapped to it, for the audit event.
    const desired = new Map<string, { name: string; values: string[] }>();
    for (const mapping of mappings) {
      if (!assertedSet.has(mapping.value)) continue;
      if (mapping.group.sourceId !== null) continue;
      vouched.add(mapping.groupId);
      // A deactivated group takes no new members from here.
      if (mapping.group.status !== 'active') continue;
      const entry = desired.get(mapping.groupId) ?? { name: mapping.group.name, values: [] };
      entry.values.push(mapping.value);
      desired.set(mapping.groupId, entry);
    }

    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { login: true, status: true },
    });
    const login = user?.login ?? null;

    const memberOf = new Set(memberships.map((m) => m.groupId));
    // A deactivated account is refused by `authorize()` after this; it gains
    // nothing on the way. Withdrawals still apply.
    const toAdd =
      user?.status === 'active'
        ? [...desired.entries()].filter(([groupId]) => !memberOf.has(groupId))
        : [];
    const toRemove = managed.filter((m) => !vouched.has(m.groupId));
    if (toAdd.length === 0 && toRemove.length === 0) return { added: [], removed: [] };

    const added: string[] = [];
    const removed: string[] = [];

    for (const membership of toRemove) {
      // Matched on origin and provider again, in the statement that deletes:
      // a row an administrator made direct between the read and here stays.
      const { count } = await tx.groupMembership.deleteMany({
        where: { id: membership.id, origin: 'upstream', upstreamIdpId: upstream.id },
      });
      if (count === 0) continue;
      removed.push(membership.groupId);
      await recordEvent(tx, {
        actorUserId: null,
        action: 'federation.group_member_removed',
        targetType: 'Group',
        targetId: membership.groupId,
        outcome: 'success',
        sourceIp,
        payload: {
          group: membership.group.name,
          login,
          userId,
          upstreamIdpId: upstream.id,
          upstream: upstream.name,
        },
      });
    }

    for (const [groupId, entry] of toAdd) {
      // Two sign-ins of one person can arrive together; the second finds the
      // row there and has nothing to record.
      const { count } = await tx.groupMembership.createMany({
        data: [{ tenantId, groupId, userId, origin: 'upstream', upstreamIdpId: upstream.id }],
        skipDuplicates: true,
      });
      if (count === 0) continue;
      added.push(groupId);
      await recordEvent(tx, {
        actorUserId: null,
        action: 'federation.group_member_added',
        targetType: 'Group',
        targetId: groupId,
        outcome: 'success',
        sourceIp,
        payload: {
          group: entry.name,
          login,
          userId,
          upstreamIdpId: upstream.id,
          upstream: upstream.name,
          assertedValues: entry.values.sort(),
        },
      });
    }

    return { added, removed };
  });
}
