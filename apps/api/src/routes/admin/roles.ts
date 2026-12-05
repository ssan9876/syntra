import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  idParam,
  patchRoleBody,
  roleAssignmentBody,
  roleAssignmentParams,
  roleAssignmentQuery,
  roleBody,
} from '@syntra/contracts';
import {
  ALL_PERMISSIONS,
  PERMISSIONS,
  RESTRICTED_PERMISSIONS,
  RoleRefusedError,
  assertMayChangeRoleHolders,
  assertOperatorPermissions,
  assertPermissionNames,
  assertRolePermissionChange,
  assignRole,
  countHoldersOf,
  createRole,
  createRoleFromPreset,
  ROLE_PRESETS,
  deleteRole,
  isChangeClassHeld,
  isOperatorOnlyPermission,
  isOperatorTenant,
  isOwner,
  listRolesWithAssignmentCounts,
  privilegedPermissionsIn,
  recordEvent,
  revokeRole,
  roleAssignRevision,
  roleIsPrivileged,
  roleUpdateRevision,
  ROLE_ASSIGN_OPERATION,
  ROLE_UPDATE_OPERATION,
  updateRole,
} from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';
import { heldReply, holdPrivilegedChange } from '../../privileged-changes.js';

/**
 * The role surface, which did not exist at all.
 *
 * `Role.permissions` was written once by the seed and never again: no
 * migration, no backfill, no API. The catalogue grew in six later commits, so
 * an upgraded installation's Owner got 403 on every new module -- the Updates
 * page most visibly, since `deployment.manage` was added after every existing
 * deployment had already been seeded -- and the only remedy was raw SQL
 * against the `Role` table. `rbac.manage` itself gated nothing, because
 * nothing consulted it.
 *
 * Guarded by `rbac.manage`, which finally means something. Every mutation is
 * audited in the same transaction as the write, like every other admin route
 * in this directory.
 */
export async function registerAdminRoleRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  /**
   * Refuses to be the change that locks the installation out of itself.
   *
   * Run INSIDE the writing transaction, after the write, so it sees the state
   * the change actually produced rather than a prediction of it -- and so
   * throwing rolls the write back. Predicting the post-change holder set in
   * memory would mean reimplementing `hasPermission`'s rules here, and the two
   * would disagree the first time one of them changed.
   *
   * Only `rbac.manage` is guarded. Every other permission can be taken away
   * and given back by somebody holding this one; this is the only one whose
   * absence is unrecoverable without a database client, which is exactly the
   * state this module was built to end.
   */
  const guardRbac = async (tx: Parameters<typeof countHoldersOf>[0]): Promise<void> => {
    if ((await countHoldersOf(tx, PERMISSIONS.RBAC_MANAGE)) > 0) return;
    throw new RoleRefusedError(
      'would-strand-rbac',
      'Nobody would hold rbac.manage. Give it to another account first.',
    );
  };

  /** Domain refusals become 4xx problems carrying their code. */
  const asProblem = (cause: unknown): never => {
    if (cause instanceof RoleRefusedError) {
      const status =
        cause.code === 'unknown-permission' ||
        cause.code === 'restricted-permission' ||
        cause.code === 'operator-only-permission'
          ? 422
          : cause.code === 'owner-only' ? 403
            : 409;
      throw new ProblemError(status, cause.code, 'Cannot be saved', cause.message);
    }
    throw cause;
  };

  /**
   * The Owner-only rule for the Data deletion role. A refusal is audited in
   * the same transaction (which then commits) and returned for the caller to
   * throw once it has.
   */
  const ownerOnlyRefusal = async (
    tx: Parameters<typeof countHoldersOf>[0],
    request: FastifyRequest,
    roleId: string,
    userId: string,
    action: 'rbac.role_assigned' | 'rbac.role_revoked',
  ): Promise<RoleRefusedError | null> => {
    try {
      await assertMayChangeRoleHolders(tx, request.session.userId, roleId);
      return null;
    } catch (cause) {
      if (!(cause instanceof RoleRefusedError)) throw cause;
      await recordEvent(tx, {
        actorUserId: request.session.userId,
        action,
        targetType: 'User',
        targetId: userId,
        outcome: 'failure',
        sourceIp: request.ip,
        payload: { roleId, reason: 'owner_only' },
      });
      return cause;
    }
  };

  app.get(
    '/roles/presets',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async () => ({ presets: ROLE_PRESETS }),
  );

  app.post(
    '/roles/presets/:key',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async (request, reply) => {
      const { key } = request.params as { key: string };
      if (!ROLE_PRESETS.some((preset) => preset.key === key)) {
        throw new ProblemError(404, 'not-found', 'No such role preset');
      }
      try {
        const created = await request.db(async (tx) => {
          const preset = ROLE_PRESETS.find((candidate) => candidate.key === key)!;
          if (await tx.role.findFirst({ where: { name: preset.name }, select: { id: true } })) {
            throw new ProblemError(409, 'role-exists', 'Role already exists', `Edit the "${preset.name}" role instead.`);
          }
          const role = await createRoleFromPreset(tx, key);
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'rbac.role_created',
            targetType: 'Role',
            targetId: role.id,
            outcome: 'success',
            sourceIp: request.ip,
            payload: { name: role.name, permissions: role.permissions, preset: key },
          });
          return role;
        });
        return reply.status(201).send(created);
      } catch (cause) {
        return asProblem(cause);
      }
    },
  );

  app.get(
    '/roles',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async (request) => ({
      // Shown, never offered as a checkbox: only the Data deletion role holds them.
      restricted: [...RESTRICTED_PERMISSIONS],
      ...(await request.db(async (tx) => ({
        // The CATALOGUE travels with the list. The console renders a checkbox
        // per permission and has no other way to know what they are -- and a
        // hard-coded copy in the web bundle is the second definition this
        // module exists to avoid. Outside the operator tenant it leaves out
        // `deployment.manage`.
        catalog: (await isOperatorTenant(tx))
          ? [...ALL_PERMISSIONS]
          : ALL_PERMISSIONS.filter((permission) => !isOperatorOnlyPermission(permission)),
        roles: await listRolesWithAssignmentCounts(tx),
        // Whether this caller may grant or remove the Data deletion role.
        viewerIsOwner: await isOwner(tx, request.session.userId),
      }))),
    }),
  );

  app.post(
    '/roles',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async (request, reply) => {
      const body = roleBody.parse(request.body);
      try {
        const created = await request.db(async (tx) => {
          await assertOperatorPermissions(tx, body.permissions);
          const role = await createRole(
            tx,
            body.name,
            assertPermissionNames(body.permissions),
            body.description === null ? {} : { description: body.description },
          );
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'rbac.role_created',
            targetType: 'Role',
            targetId: role.id,
            outcome: 'success',
            sourceIp: request.ip,
            payload: { name: role.name, permissions: role.permissions },
          });
          return role;
        });
        return reply.status(201).send(created);
      } catch (cause) {
        return asProblem(cause);
      }
    },
  );

  app.patch(
    '/roles/:id',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = patchRoleBody.parse(request.body);
      try {
        const held = await request.db(async (tx) => {
          // SEPARATION OF DUTIES. Adding a privileged permission to a role is
          // a grant to everybody who holds it -- and to whoever is assigned it
          // next -- so where the tenant holds privileged role grants for a
          // second administrator, it is held too. Otherwise assigning a
          // harmless role and then widening it would walk round the hold.
          // The restricted-permission rules first, so a change that can never
          // be applied is refused now rather than held for an approver.
          if (body.permissions !== undefined) {
            const current = await tx.role.findUnique({
              where: { id },
              select: { name: true, systemKey: true, permissions: true },
            });
            if (current) assertRolePermissionChange(current, body.permissions);
            await assertOperatorPermissions(tx, body.permissions);
          }
          if (body.permissions !== undefined && (await isChangeClassHeld(tx, 'role_grant'))) {
            const role = await tx.role.findUnique({ where: { id }, select: { name: true, permissions: true } });
            if (!role) throw new ProblemError(404, 'not-found', 'Role not found');
            const added = privilegedPermissionsIn(assertPermissionNames(body.permissions))
              .filter((permission) => !role.permissions.includes(permission));
            if (added.length > 0) {
              const proposal = { roleId: id, patch: body };
              return holdPrivilegedChange(request, tx, {
                changeClass: 'role_grant',
                operation: ROLE_UPDATE_OPERATION,
                targetType: 'Role',
                targetId: id,
                summary: `Add ${added.join(', ')} to role "${role.name}"`,
                proposed: proposal,
                baseRevision: await roleUpdateRevision(tx, proposal),
              });
            }
          }
          await updateRole(tx, id, body);
          await guardRbac(tx);
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'rbac.role_updated',
            targetType: 'Role',
            targetId: id,
            outcome: 'success',
            sourceIp: request.ip,
            // The resulting state, not the diff of a form nobody can see
            // later. Same rule the tenant settings route follows.
            payload: { changed: Object.keys(body), ...body },
          });
          return null;
        });
        if (held) return heldReply(reply, held);
      } catch (cause) {
        asProblem(cause);
      }
      return reply.status(204).send();
    },
  );

  app.delete(
    '/roles/:id',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      try {
        await request.db(async (tx) => {
          const role = await tx.role.findUniqueOrThrow({ where: { id } });
          await deleteRole(tx, id);
          await guardRbac(tx);
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'rbac.role_deleted',
            targetType: 'Role',
            targetId: id,
            outcome: 'success',
            sourceIp: request.ip,
            payload: { name: role.name, permissions: role.permissions },
          });
        });
      } catch (cause) {
        asProblem(cause);
      }
      return reply.status(204).send();
    },
  );

  app.post(
    '/roles/:id/assignments',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = roleAssignmentBody.parse(request.body);
      const held = await request.db(async (tx) => {
        // `findUnique` and an explicit refusal, not `findUniqueOrThrow`.
        // `problem-json` deliberately does not relabel a Prisma error, so the
        // throwing form answered 500 for a well-formed id that names nothing —
        // a stale row, a copied uuid — on the one route whose job is checking
        // exactly these two ids. Which of them was wrong is the whole content
        // of the answer, so they are refused separately.
        const role = await tx.role.findUnique({ where: { id }, select: { id: true } });
        if (!role) throw new ProblemError(404, 'not-found', 'Role not found');

        const user = await tx.user.findUnique({
          where: { id: body.userId },
          select: { id: true },
        });
        if (!user) throw new ProblemError(404, 'not-found', 'User not found');

        // Data deletion is granted by an Owner only, held or not.
        const refused = await ownerOnlyRefusal(tx, request, id, body.userId, 'rbac.role_assigned');
        if (refused) return refused;

        // SEPARATION OF DUTIES: a role carrying a privileged permission is
        // granted by a second administrator where the tenant says so.
        if ((await isChangeClassHeld(tx, 'role_grant')) && (await roleIsPrivileged(tx, id))) {
          const proposal = { roleId: id, userId: body.userId, scopeOrgUnitId: body.scopeOrgUnitId ?? null };
          const roleRow = await tx.role.findUniqueOrThrow({ where: { id }, select: { name: true } });
          const userRow = await tx.user.findUniqueOrThrow({ where: { id: body.userId }, select: { login: true } });
          return holdPrivilegedChange(request, tx, {
            changeClass: 'role_grant',
            operation: ROLE_ASSIGN_OPERATION,
            targetType: 'User',
            targetId: body.userId,
            summary: `Grant role "${roleRow.name}" to ${userRow.login}${proposal.scopeOrgUnitId ? ' (scoped)' : ''}`,
            proposed: proposal,
            baseRevision: await roleAssignRevision(tx, proposal),
          });
        }

        await assignRole(tx, body.userId, id, body.scopeOrgUnitId ?? undefined);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'rbac.role_assigned',
          targetType: 'User',
          targetId: body.userId,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { roleId: id, scopeOrgUnitId: body.scopeOrgUnitId },
        });
        return null;
      });
      if (held instanceof RoleRefusedError) return asProblem(held);
      if (held) return heldReply(reply, held);
      return reply.status(204).send();
    },
  );

  app.delete(
    '/roles/:id/assignments/:userId',
    { preHandler: requirePermission(PERMISSIONS.RBAC_MANAGE) },
    async (request, reply) => {
      const { id, userId } = roleAssignmentParams.parse(request.params);
      // Which grant, where somebody holds the role more than once. Absent is
      // every scope, which is what the path alone has always meant.
      //
      // It could not be said before, and the old comment here claimed a
      // caller wanting to keep one department's grant "does it by
      // re-assigning" -- but assigning only ever adds, so withdrawing one of
      // two grants was not expressible at all. `revokeRole` has taken this
      // argument since it was written; only this layer never passed it.
      const { scopeOrgUnitId } = roleAssignmentQuery.parse(request.query);
      try {
        const refused = await request.db(async (tx) => {
          const ownerOnly = await ownerOnlyRefusal(tx, request, id, userId, 'rbac.role_revoked');
          if (ownerOnly) return ownerOnly;
          // Nothing held -- including another tenant's role or user, which
          // RLS hides -- is still a 204 (the removal is idempotent), but it
          // is not an event. It was recorded as `rbac.role_revoked`, success,
          // naming whatever ids the caller sent; the tenant-isolation probe
          // found B's role ids in A's audit trail and in A's DSAR bundles.
          if ((await revokeRole(tx, userId, id, scopeOrgUnitId)) === 0) return;
          // Unchanged by the scope, and deliberately: `countHoldersOf` counts
          // UNSCOPED holders only, so withdrawing a tenant-wide grant is
          // refused even where a scoped one survives it. Authority over one
          // department cannot restore authority over the tenant.
          await guardRbac(tx);
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'rbac.role_revoked',
            targetType: 'User',
            targetId: userId,
            outcome: 'success',
            sourceIp: request.ip,
            // Recorded even when absent: "every scope" and "the Cardiology
            // one" are different acts, and a payload that omits the field
            // leaves the log unable to say which happened.
            payload: { roleId: id, scopeOrgUnitId: scopeOrgUnitId ?? null },
          });
          return null;
        });
        if (refused) throw refused;
      } catch (cause) {
        asProblem(cause);
      }
      return reply.status(204).send();
    },
  );
}
