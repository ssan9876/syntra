import { statfs } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  PERMISSIONS,
  backupsCheck,
  checkForUpdate,
  diskCheck,
  fetchReleases,
  isNewer,
  launchUpdater,
  migrationsCheck,
  readProgress,
  recordEvent,
  releaseFilesCheck,
  releasesBetween,
  releasesCheck,
  type BackupState,
  type PreflightCheck,
  type UpdateEnvironment,
} from '@syntra/core';
import type { AgentStatus } from '../../backup-agent/client.js';
import { ProblemError } from '../../plugins/problem-json.js';
import { requireSession } from '../../plugins/require-session.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { requireRecentElevation } from '../../plugins/step-up.js';

export interface UpdateRouteOptions {
  releaseRepo: string | null;
  releaseToken: string | null;
  releaseRoot: string;
  /** `manual`: the updater does not put a failed update back. Default automatic. */
  rollback?: 'automatic' | 'manual' | undefined;
  /** Built from the port this process actually bound. See launchUpdater. */
  readyUrl: string;
  /** The backup agent's status, where one is configured; null when it did not answer. */
  backupStatus?: (() => Promise<AgentStatus | null>) | undefined;
  /** Free bytes where releases are unpacked. Test seam; defaults to statfs. */
  freeBytes?: ((path: string) => Promise<number>) | undefined;
  fetchImpl?: typeof fetch | undefined;
}

async function statfsFree(path: string): Promise<number> {
  const stats = await statfs(path);
  return stats.bavail * stats.bsize;
}

export const startRequest = z.object({
  /** Named explicitly, so a race with a newer release cannot install a
   *  version the operator never saw the notes for. */
  version: z.string().trim().min(1).max(64),
});

/**
 * Updating the deployment from the console.
 *
 * Every route here is behind `deployment.manage` rather than `tenant.manage`.
 * The distinction is not bureaucratic: this restarts the installation, migrates
 * the database and signs everybody out for a minute, and in a shared
 * deployment that is not one customer's administrator's decision to make.
 */
export async function registerAdminUpdateRoutes(
  app: FastifyInstance,
  options: UpdateRouteOptions,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  const env = (): UpdateEnvironment => ({
    repo: options.releaseRepo ?? '',
    token: options.releaseToken,
    root: options.releaseRoot,
    readyUrl: options.readyUrl,
    fetchImpl: options.fetchImpl,
  });

  // RELEASE_REPO alone turns updating on; RELEASE_TOKEN is for a private one.
  const configured = (): boolean => options.releaseRepo !== null;

  app.get(
    '/update',
    { preHandler: requirePermission(PERMISSIONS.DEPLOYMENT_MANAGE) },
    async () => {
      const availability = await checkForUpdate(env());
      return {
        ...availability,
        // Read from disk rather than remembered: the process that started the
        // last update was restarted by it.
        progress: readProgress(options.releaseRoot),
        rollback: options.rollback ?? 'automatic',
      };
    },
  );

  // What the update to the newest release would install and change, and
  // whether this install is ready for it. Every check is read fresh: it is
  // asked for once, when the page offers an update, and again on Check again.
  app.get(
    '/update/preflight',
    { preHandler: requirePermission(PERMISSIONS.DEPLOYMENT_MANAGE) },
    async () => {
      const availability = await checkForUpdate(env());
      const latest = availability.latest;
      if (!availability.updateAvailable || latest === null || options.releaseRepo === null) {
        return { target: null, ready: false, releases: [], checks: [] };
      }

      const listed = await fetchReleases(options.releaseToken, options.releaseRepo, options.fetchImpl);
      const between = listed.ok ? releasesBetween(listed.releases, availability.current, latest.version) : [];
      const releases = between.length > 0 ? between : [latest];

      const checks: PreflightCheck[] = [releaseFilesCheck(latest), releasesCheck(releases, availability.current), migrationsCheck(releases)];

      try {
        checks.push(diskCheck(await (options.freeBytes ?? statfsFree)(options.releaseRoot), options.releaseRoot));
      } catch {
        // No release root here (a working tree never gets this far, but a
        // misconfigured SYNTRA_ROOT might): the updater reports that itself.
      }

      let backup: BackupState = { configured: false };
      if (options.backupStatus) {
        const status = await options.backupStatus();
        backup = status
          ? { configured: true, reachable: true, lastSuccessAt: status.health.lastBackupSuccessAt }
          : { configured: true, reachable: false };
      }
      checks.push(backupsCheck(backup, new Date()));

      return {
        target: latest.version,
        ready: !checks.some((check) => check.status === 'fail'),
        releases: releases.map(({ version, released, notes }) => ({ version, released, notes })),
        checks,
      };
    },
  );

  app.get(
    '/update/status',
    { preHandler: requirePermission(PERMISSIONS.DEPLOYMENT_MANAGE) },
    async () => ({ progress: readProgress(options.releaseRoot) }),
  );

  app.post(
    '/update',
    { preHandler: requirePermission(PERMISSIONS.DEPLOYMENT_MANAGE) },
    async (request, reply) => {
      const { version } = startRequest.parse(request.body);
      await requireRecentElevation(request, {
        action: 'deployment.update_requested',
        targetType: 'Deployment',
        targetId: null,
        payload: { to: version },
        doing: 'Updating Syntra',
      });

      if (!configured()) {
        throw new ProblemError(
          409,
          'updates-not-configured',
          'Updates are not configured',
          'No release repository is configured. Set RELEASE_REPO.',
        );
      }

      const availability = await checkForUpdate(env());
      if (!availability.updatable) {
        // 422 rather than 409: the request is well formed and the caller is
        // entitled to make it; this install simply is not a thing that can be
        // updated from here.
        throw new ProblemError(
          422,
          'not-updatable',
          'This install cannot be updated from the console',
          availability.reason ?? 'This install cannot be updated from the console.',
        );
      }

      if (!isNewer(version, availability.current)) {
        throw new ProblemError(
          422,
          'not-newer',
          'That version is not newer',
          `Running ${availability.current}; ${version} is not newer.`,
        );
      }

      const progress = readProgress(options.releaseRoot);
      if (progress?.running) {
        throw new ProblemError(
          409,
          'update-in-progress',
          'An update is already running',
          `An update is already at the "${progress.step}" step. Wait for it to finish.`,
        );
      }

      // Audited BEFORE it starts, and deliberately: the restart this causes
      // may well kill this process before any later write could land, and an
      // update with no record of who asked for it is the one nobody can
      // account for afterwards.
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'deployment.update_requested',
          targetType: 'Deployment',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { from: availability.current, to: version },
        }),
      );

      const launched = launchUpdater(env(), version);
      if (!launched.ok) {
        throw new ProblemError(
          500,
          'update-not-started',
          'The updater could not be started',
          launched.reason,
        );
      }

      // 202: it has been accepted and is happening elsewhere. A 200 would
      // imply this response came back after the work, and the work outlives
      // the process answering.
      return reply.status(202).send({
        started: true,
        from: availability.current,
        to: version,
      });
    },
  );

  app.post(
    '/update/rollback',
    { preHandler: requirePermission(PERMISSIONS.DEPLOYMENT_MANAGE) },
    async (request, reply) => {
      await requireRecentElevation(request, {
        action: 'deployment.rollback_requested',
        targetType: 'Deployment',
        targetId: null,
        doing: 'Rolling back Syntra',
      });
      if (!configured()) {
        throw new ProblemError(
          409,
          'updates-not-configured',
          'Updates are not configured',
          'No release configuration, so there is nothing to roll back to.',
        );
      }
      if (options.rollback === 'manual') {
        throw new ProblemError(
          409,
          'rollback-not-available',
          'Rollback not available',
          'This install is rolled back by hand. Restore the database dump taken before the update.',
        );
      }

      const progress = readProgress(options.releaseRoot);
      if (progress?.running) {
        throw new ProblemError(
          409,
          'update-in-progress',
          'An update is already running',
          `An update is at the "${progress.step}" step. Wait for it to finish.`,
        );
      }

      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'deployment.rollback_requested',
          targetType: 'Deployment',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          payload: {},
        }),
      );

      const launched = launchUpdater(env(), '--rollback');
      if (!launched.ok) {
        throw new ProblemError(
          500,
          'rollback-not-started',
          'The rollback could not be started',
          launched.reason,
        );
      }
      return reply.status(202).send({ started: true });
    },
  );
}
