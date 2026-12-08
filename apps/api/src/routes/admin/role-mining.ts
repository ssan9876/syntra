import type { FastifyInstance } from 'fastify';
import {
  dismissSuggestionBody,
  idParam,
  roleMiningSettingsBody,
  suggestionPeopleQuery,
} from '@syntra/contracts';
import {
  PERMISSIONS,
  ROLE_MINING_JOB,
  RoleMiningRefusedError,
  dismissSuggestion,
  hasPermission,
  openSuggestion,
  permissionForSuggestionKind,
  restoreDismissal,
  roleMiningOverview,
  startRoleMiningRun,
  suggestionPeople,
  updateRoleMiningSettings,
  type Scheduler,
} from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import { requirePermission, tokenScopeAllows } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';
import { schedulerOr503 } from './exports.js';

/** A refusal from the service, as the problem the caller reads. */
function refusal(cause: unknown): never {
  if (cause instanceof RoleMiningRefusedError) {
    if (cause.code === 'not_found') throw new ProblemError(404, 'not-found', cause.message);
    throw new ProblemError(409, `role-mining-${cause.code.replace(/_/g, '-')}`, cause.message);
  }
  throw cause;
}

/**
 * Role mining: candidate rules from the snapshot.
 *
 * Reading needs `govern.read` held for the WHOLE tenant: `requirePermission`
 * asks unscoped, so an org-unit-scoped holder is refused. A suggestion counts
 * people across every department, which a scoped reader may not see.
 *
 * Running, dismissing and the settings need `govern.manage`. "Create rule"
 * also needs the permission of the editor it opens (`provision.manage`,
 * `directory.write` or `access.manage`), where the rule is then saved through
 * its ordinary route.
 */
export async function registerAdminRoleMiningRoutes(
  app: FastifyInstance,
  options: { scheduler?: () => Scheduler | null } = {},
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  app.get(
    '/govern/role-mining',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_READ) },
    async (request) => request.db((tx) => roleMiningOverview(tx)),
  );

  app.put(
    '/govern/role-mining/settings',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const body = roleMiningSettingsBody.parse(request.body ?? {});
      const settings = await updateRoleMiningSettings(request.tenantId, request.session.userId, body);
      return { settings };
    },
  );

  app.post(
    '/govern/role-mining/runs',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const scheduler = schedulerOr503(options.scheduler);
      const run = await startRoleMiningRun(request.tenantId, {
        actorUserId: request.session.userId,
        trigger: 'manual',
      }).catch(refusal);
      const jobId = await scheduler.enqueue(ROLE_MINING_JOB, { tenantId: request.tenantId, runId: run.id });
      if (jobId === null) {
        await request.db((tx) =>
          tx.roleMiningRun.update({
            where: { id: run.id },
            data: { status: 'failed', error: 'Analysis was not queued. Check the API log.', finishedAt: new Date() },
          }),
        );
        throw new ProblemError(503, 'scheduler-unavailable', 'Analysis was not queued', 'Check the API log.');
      }
      return reply.status(202).send({ run });
    },
  );

  app.get(
    '/govern/role-mining/suggestions/:id/people',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const query = suggestionPeopleQuery.parse(request.query);
      return request
        .db((tx) =>
          suggestionPeople(tx, id, {
            show: query.show,
            ...(query.limit === undefined ? {} : { limit: query.limit }),
          }),
        )
        .catch(refusal);
    },
  );

  app.post(
    '/govern/role-mining/suggestions/:id/open',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request
        .db(async (tx) => {
          const row = await tx.roleMiningSuggestion.findUnique({ where: { id }, select: { kind: true } });
          if (row === null) throw new RoleMiningRefusedError('not_found', 'Suggestion not found.');
          const needed = permissionForSuggestionKind(row.kind);
          const allowed =
            (await hasPermission(tx, request.session.userId, needed)) && tokenScopeAllows(request, needed);
          if (!allowed) throw new ProblemError(403, 'forbidden', 'Forbidden', `Requires ${needed}`);
          return { prefill: await openSuggestion(tx, id, request.session.userId) };
        })
        .catch(refusal);
    },
  );

  app.post(
    '/govern/role-mining/suggestions/:id/dismiss',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = dismissSuggestionBody.parse(request.body ?? {});
      return request
        .db((tx) => dismissSuggestion(tx, id, { actorUserId: request.session.userId, reason: body.reason }))
        .catch(refusal);
    },
  );

  app.get(
    '/govern/role-mining/dismissals',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_READ) },
    async (request) =>
      request.db(async (tx) => ({
        dismissals: await tx.roleMiningDismissal.findMany({ orderBy: { dismissedAt: 'desc' }, take: 500 }),
      })),
  );

  app.delete(
    '/govern/role-mining/dismissals/:id',
    { preHandler: requirePermission(PERMISSIONS.GOVERN_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      await request.db((tx) => restoreDismissal(tx, id, request.session.userId)).catch(refusal);
      return reply.status(204).send();
    },
  );
}
