import type { FastifyInstance } from 'fastify';
import { pagingQuery, statusPageQuery } from './list-query.js';
import {
  createGroupRequest,
  applyGroupRuleRequest,
  deactivateGroupRequest,
  groupMembershipRuleRequest,
  idParam,
  membershipParams,
  patchGroupRequest,
} from '@syntra/contracts';
import {
  GroupRuleSourceOwnedError,
  PERMISSIONS,
  addMember,
  applyGroupRule,
  parseMembershipRule,
  previewGroupRule,
  setGroupMembershipRule,
  createGroup,
  deactivateGroup,
  listGroups,
  listMembersPage,
  reactivateGroup,
  recordEvent,
  removeMember,
} from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import { requireSession } from '../../plugins/require-session.js';
import { requirePermission } from '../../plugins/require-permission.js';

export async function registerAdminGroupRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  /**
   * Deactivate, never delete — the rule this whole product runs on.
   *
   * A group is what entitlements are granted to, so deleting one silently
   * revokes access from everybody in it and takes the record of who had what
   * with it. Deactivating leaves the memberships standing, grants nothing, and
   * can be undone. Directory Sync already does exactly this when a group
   * vanishes from its source.
   */
  app.post(
    '/groups/:id/deactivate',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { reason } = deactivateGroupRequest.parse(request.body);
      return request.db(async (tx) => {
        const existing = await tx.group.findUnique({ where: { id } });
        if (!existing) throw new ProblemError(404, 'not-found', 'Group not found');
        const updated = await deactivateGroup(tx, id, reason);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'group.deactivate',
          targetType: 'Group',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { name: existing.name, reason },
        });
        return updated;
      });
    },
  );

  app.post(
    '/groups/:id/reactivate',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const existing = await tx.group.findUnique({ where: { id } });
        if (!existing) throw new ProblemError(404, 'not-found', 'Group not found');
        // A name is unique among active groups, so another group may have
        // taken this one's name while it was inactive.
        if (existing.status !== 'active') {
          const clash = await tx.group.findFirst({
            where: { name: existing.name, status: 'active', id: { not: id } },
            select: { id: true },
          });
          if (clash) {
            throw new ProblemError(
              409,
              'name-taken',
              'Name in use',
              `Active group "${existing.name}" already exists. Rename one of them, then reactivate.`,
              { errors: [{ path: 'name', message: `Active group "${existing.name}" already exists` }], groupId: clash.id },
            );
          }
        }
        const updated = await reactivateGroup(tx, id);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'group.reactivate',
          targetType: 'Group',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { name: existing.name },
        });
        return updated;
      });
    },
  );

  app.get(
    '/groups',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_READ) },
    async (request) => {
      const { q, status, page, pageSize } = statusPageQuery.parse(request.query);
      const result = await request.db((tx) =>
        listGroups(tx, { search: q, status, page, pageSize }),
      );
      return {
        groups: result.rows,
        total: result.total,
        page: result.page,
        pageSize: result.pageSize,
      };
    },
  );

  /**
   * One group, read on its own.
   *
   * Its own row only. Membership keeps `/groups/:id/members`, which the record
   * screen reloads by itself after an add or a remove -- folding the members
   * in here would mean refetching the group every time the answer to a
   * question about somebody else changed.
   */
  app.get(
    '/groups/:id',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const group = await tx.group.findUnique({ where: { id } });
        // 404, not an empty body, for the reason the unit record gives: a
        // deleted group and a mistyped id are the same URL.
        if (!group) throw new ProblemError(404, 'not-found', 'Group not found');
        return group;
      });
    },
  );

  app.post(
    '/groups',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request, reply) => {
      const body = createGroupRequest.parse(request.body);

      const group = await request.db(async (tx) => {
        // Active groups only: a deactivated group no longer holds its name.
        const existing = await tx.group.findFirst({ where: { name: body.name, status: 'active' } });
        if (existing) {
          throw new ProblemError(
            409,
            'conflict',
            'Conflict',
            `group already exists: ${body.name}`,
          );
        }

        const created = await createGroup(tx, body.name, body.description);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'group.create',
          targetType: 'Group',
          targetId: created.id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { name: created.name },
        });
        return created;
      });

      return reply.status(201).send(group);
    },
  );

  app.get(
    '/groups/:id/members',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { page, pageSize } = pagingQuery.parse(request.query);
      const result = await request.db((tx) => listMembersPage(tx, id, { page, pageSize }));
      return { users: result.rows, total: result.total, page: result.page, pageSize: result.pageSize };
    },
  );

  app.post(
    '/groups/:id/members/:userId',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request, reply) => {
      const { id, userId } = membershipParams.parse(request.params);

      await request.db(async (tx) => {
        const group = await tx.group.findUnique({ where: { id } });
        const user = await tx.user.findUnique({ where: { id: userId } });
        if (!group || !user) {
          throw new ProblemError(404, 'not-found', 'Group or user not found');
        }

        await addMember(tx, id, userId);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'group.addMember',
          targetType: 'Group',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          // `userId` so Govern can credit the membership to this event even
          // after the login is renamed.
          payload: { group: group.name, login: user.login, userId },
        });
      });

      return reply.status(204).send();
    },
  );

  app.delete(
    '/groups/:id/members/:userId',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request, reply) => {
      const { id, userId } = membershipParams.parse(request.params);

      await request.db(async (tx) => {
        const membership = await tx.groupMembership.findUnique({
          where: { groupId_userId: { groupId: id, userId } },
          include: { user: true },
        });
        // The rule would put them back on its next pass.
        if (membership?.origin === 'rule') {
          throw new ProblemError(
            409,
            'rule-member',
            'Added by the group rule',
            `${membership.user.displayName} matches this group's rule. Change the rule to remove them.`,
          );
        }
        // Their next sign-in through the provider would put them back.
        if (membership?.origin === 'upstream') {
          throw new ProblemError(
            409,
            'upstream-member',
            'Added by an identity provider',
            `${membership.user.displayName} was added by an identity provider's group mapping. Change the mapping to remove them.`,
          );
        }
        // Idempotent (204 either way), but only a removal is an event: a
        // success naming a user who was never a member -- another tenant's,
        // which RLS hides -- is a false record. Found by the tenant-isolation
        // probe.
        if ((await removeMember(tx, id, userId)) === 0) return;
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'group.removeMember',
          targetType: 'Group',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { userId },
        });
      });

      return reply.status(204).send();
    },
  );

  /** Sets or clears the membership rule and applies it at once. */
  app.put(
    '/groups/:id/rule',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { rule } = groupMembershipRuleRequest.parse(request.body);
      return request.db(async (tx) => {
        try {
          const changes = await setGroupMembershipRule(tx, id, rule, {
            actorUserId: request.session.userId,
            sourceIp: request.ip,
          });
          if (!changes && !(await tx.group.findUnique({ where: { id } }))) {
            throw new ProblemError(404, 'not-found', 'Group not found');
          }
          const group = await tx.group.findUnique({ where: { id } });
          return {
            group,
            added: changes?.add.length ?? 0,
            removed: changes?.remove.length ?? 0,
          };
        } catch (error) {
          if (error instanceof GroupRuleSourceOwnedError) {
            throw new ProblemError(
              409,
              'source-owned',
              'Managed by a directory source',
              'This group is synced from a directory source. Its members come from the directory.',
            );
          }
          throw error;
        }
      });
    },
  );

  /**
   * Who a rule would add and remove, without saving it. Names are capped at
   * 50 per side; the counts are exact.
   */
  app.post(
    '/groups/:id/rule/preview',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { rule } = groupMembershipRuleRequest.parse(request.body);
      const condition = rule === null ? null : parseMembershipRule(rule);
      return request.db(async (tx) => {
        const group = await tx.group.findUnique({ where: { id } });
        if (!group) throw new ProblemError(404, 'not-found', 'Group not found');
        const changes = await previewGroupRule(tx, id, condition);
        const sample = async (ids: string[]) =>
          tx.user.findMany({
            where: { id: { in: ids.slice(0, 50) } },
            select: { id: true, login: true, displayName: true },
            orderBy: { displayName: 'asc' },
          });
        return {
          add: { count: changes.add.length, users: await sample(changes.add) },
          remove: { count: changes.remove.length, users: await sample(changes.remove) },
          keep: { count: changes.keep.length },
        };
      });
    },
  );

  /** Applies the saved rule now instead of waiting for the hourly pass. */
  app.post(
    '/groups/:id/rule/apply',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { confirm } = applyGroupRuleRequest.parse(request.body ?? {});
      return request.db(async (tx) => {
        const group = await tx.group.findUnique({ where: { id } });
        if (!group) throw new ProblemError(404, 'not-found', 'Group not found');
        if (group.membershipRule === null) {
          throw new ProblemError(409, 'no-rule', 'No membership rule', `Group "${group.name}" has no membership rule.`);
        }
        if (group.status !== 'active') {
          throw new ProblemError(409, 'inactive', 'Group inactive', `Group "${group.name}" is inactive. Reactivate it first.`);
        }
        const result = await applyGroupRule(tx, id, {
          actorUserId: request.session.userId,
          sourceIp: request.ip,
          ...(confirm === undefined ? {} : { confirm }),
        });
        if (result?.held) {
          throw new ProblemError(
            409,
            'rule-held',
            'Rule held',
            `Rule would remove ${result.remove.length} of ${result.remove.length + result.keep.length} members of "${group.name}". Apply anyway to confirm.`,
            { wouldRemove: result.remove.length },
          );
        }
        return { added: result?.add.length ?? 0, removed: result?.remove.length ?? 0 };
      });
    },
  );

  /**
   * Editing a group that already exists.
   *
   * The four directory pages could create and deactivate and nothing else, so
   * a group named wrongly had to be deactivated and replaced — which loses its
   * memberships and its assignments, and leaves a permanent inactive row that
   * only exists because of a typo.
   *
   * A SOURCE-OWNED GROUP IS REFUSED. Its name comes from the directory it was
   * read out of, and the next sync run would overwrite the edit — a change
   * that appears to work and silently reverts is worse than one that is not
   * offered. The console hides the control for the same reason; this is the
   * check that holds when something calls the API directly.
   */
  app.patch(
    '/groups/:id',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = patchGroupRequest.parse(request.body);

      return request.db(async (tx) => {
        const existing = await tx.group.findUnique({ where: { id } });
        if (!existing) throw new ProblemError(404, 'not-found', 'Group not found');
        if (existing.sourceId) {
          throw new ProblemError(
            409,
            'source-owned',
            'Managed by a directory source',
            'This group is synced from a directory source. Edit it in the directory.',
          );
        }

        if (body.name !== undefined && body.name !== existing.name && existing.status === 'active') {
          const clash = await tx.group.findFirst({ where: { name: body.name, status: 'active' } });
          if (clash) {
            // Marked against the field rather than raised as a banner: the
            // reader is looking at a form with a name box in it.
            throw new ProblemError(409, 'conflict', 'Conflict', undefined, {
              errors: [{ path: 'name', message: `group already exists: ${body.name}` }],
            });
          }
        }

        const updated = await tx.group.update({
          where: { id },
          data: {
            ...(body.name === undefined ? {} : { name: body.name }),
            ...(body.description === undefined ? {} : { description: body.description }),
          },
        });
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'group.update',
          targetType: 'Group',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          // Both sides, so the trail says what it was as well as what it became.
          payload: { from: { name: existing.name }, to: { name: updated.name } },
        });
        return updated;
      });
    },
  );
}
