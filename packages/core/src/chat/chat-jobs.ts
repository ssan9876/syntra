import { prisma, withTenant } from '@syntra/db';
import { DELIVERY_QUEUE, type Scheduler } from '../jobs/scheduler.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { claimExpiry, utcTimestamp } from '../notify/delivery-claim.js';
import { httpPoster, type PostAttempt, type WebhookPoster } from '../notify/webhook-jobs.js';
import { classifyStatus, nextAttemptAt, WEBHOOK_MAX_ATTEMPTS } from '../notify/webhook-retry.js';
import { listIncidents } from '../health/incidents.js';
import { runAttentionSummary } from '../health/attention.js';
import { readLifecyclePolicy } from '../lifecycle/policy.js';
import { slackCredentials, teamsWorkflowUrl } from './connection-service.js';
import { renderChatMessage, toSlack, toTeams } from './messages.js';
import { slackApi, type SlackApi } from './slack-api.js';
import { enqueueChatAlerts, type ChatAlert } from './chat-outbox.js';

export const CHAT_DELIVER_JOB = 'chat.deliver';
export const CHAT_ALERTS_JOB = 'chat.alerts';

/** Attempts before a chat message is given up, on the webhook schedule. */
export const CHAT_MAX_ATTEMPTS = WEBHOOK_MAX_ATTEMPTS;

export interface ChatJobPayload {
  tenantId: string;
}

export function chatScheduleKey(tenantId: string, purpose: 'deliver' | 'alerts'): string {
  return `chat/${purpose}/${tenantId}`;
}

export interface ChatJobOptions {
  now?: Date;
  publicUrl?: string;
  /** The Slack Web API. A fake in tests. */
  slack?: SlackApi;
  /** How a Teams card is posted. A fake in tests. */
  teamsPoster?: WebhookPoster;
  allowPrivateAddresses?: boolean;
  batchSize?: number;
}

type Attempt = { ok: true } | { ok: false; error: string; retry: boolean; retryAfterMs?: number };

function fromPost(attempt: PostAttempt): Attempt {
  if ('error' in attempt) return { ok: false, error: attempt.error, retry: true };
  const outcome = classifyStatus(attempt.status);
  if (outcome === 'delivered') return { ok: true };
  return {
    ok: false,
    error: `Teams returned HTTP ${attempt.status}.`,
    retry: outcome === 'retry',
    ...(attempt.retryAfterMs === undefined ? {} : { retryAfterMs: attempt.retryAfterMs }),
  };
}

/**
 * Sends the chat messages that are due.
 *
 * The outbox's three phases: claim and read out (with the credentials) in one
 * transaction, post with none held, write the results back in another.
 */
export async function runChatDeliveryJob(
  provider: MasterKeyProvider,
  payload: ChatJobPayload,
  options: ChatJobOptions = {},
): Promise<{ sent: number; failed: number; abandoned: number }> {
  const now = options.now ?? new Date();
  const publicUrl = options.publicUrl ?? '';
  const batchSize = options.batchSize ?? 100;
  const allowPrivate = options.allowPrivateAddresses ?? true;
  const slack = options.slack ?? slackApi({ allowPrivateAddresses: allowPrivate });
  const postTeams = options.teamsPoster ?? httpPoster(allowPrivate);

  const tenant = await prisma.tenant.findUnique({ where: { id: payload.tenantId }, select: { id: true } });
  if (tenant === null) return { sent: 0, failed: 0, abandoned: 0 };

  const work = await withTenant(payload.tenantId, async (tx) => {
    const claimed = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "ChatDelivery" SET "claimedUntil" = ${utcTimestamp(claimExpiry(now))}
      WHERE id IN (
        SELECT id FROM "ChatDelivery"
        WHERE "sentAt" IS NULL
          AND "nextAttemptAt" <= ${utcTimestamp(now)}
          AND attempts < ${CHAT_MAX_ATTEMPTS}
          AND ("claimedUntil" IS NULL OR "claimedUntil" < ${utcTimestamp(now)})
        ORDER BY "nextAttemptAt"
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id`;
    if (claimed.length === 0) return null;
    const rows = await tx.chatDelivery.findMany({
      where: { id: { in: claimed.map((row) => row.id) } },
      orderBy: { nextAttemptAt: 'asc' },
    });
    const directUsers = [...new Set(rows.filter((r) => r.userId !== null).map((r) => r.userId!))];
    const links =
      directUsers.length === 0
        ? []
        : await tx.chatAccountLink.findMany({
            where: { userId: { in: directUsers }, provider: 'slack' },
            select: { userId: true, externalUserId: true },
          });
    return {
      rows,
      linkOf: new Map(links.map((l) => [l.userId, l.externalUserId])),
      slack: await slackCredentials(tx, provider),
      teamsUrl: await teamsWorkflowUrl(tx, provider),
    };
  });
  if (work === null) return { sent: 0, failed: 0, abandoned: 0 };

  const results: { id: string; attempt: Attempt }[] = [];
  for (const row of work.rows) {
    const message = renderChatMessage(row.template, (row.vars ?? {}) as Record<string, string>, {
      requestId: row.requestId,
      publicUrl,
    });
    if (row.provider === 'slack') {
      if (work.slack === null) {
        results.push({ id: row.id, attempt: { ok: false, error: 'Slack is turned off.', retry: false } });
        continue;
      }
      // Sent only to the Slack account the person has connected NOW: one
      // disconnected since this was queued is not written to.
      if (row.kind === 'direct' && (row.userId === null || work.linkOf.get(row.userId) !== row.destination)) {
        results.push({ id: row.id, attempt: { ok: false, error: 'Slack account no longer connected.', retry: false } });
        continue;
      }
      const result = await slack('chat.postMessage', work.slack.botToken, {
        channel: row.destination,
        ...toSlack(message),
        unfurl_links: false,
        unfurl_media: false,
      });
      results.push({ id: row.id, attempt: result.ok ? { ok: true } : result });
      continue;
    }
    if (work.teamsUrl === null) {
      results.push({ id: row.id, attempt: { ok: false, error: 'Teams is turned off.', retry: false } });
      continue;
    }
    const posted = await postTeams(
      work.teamsUrl,
      JSON.stringify(toTeams(message)),
      { 'content-type': 'application/json', 'user-agent': 'Syntra' },
      10_000,
    );
    results.push({ id: row.id, attempt: fromPost(posted) });
  }

  let sent = 0;
  let failed = 0;
  let abandoned = 0;
  await withTenant(payload.tenantId, async (tx) => {
    for (const { id, attempt } of results) {
      if (attempt.ok) {
        await tx.chatDelivery.update({
          where: { id },
          data: { sentAt: now, attempts: { increment: 1 }, lastError: null, claimedUntil: null },
        });
        sent += 1;
        continue;
      }
      const row = work.rows.find((r) => r.id === id)!;
      const attempts = attempt.retry ? row.attempts + 1 : CHAT_MAX_ATTEMPTS;
      const scheduled = attempt.retry ? nextAttemptAt(attempts, now) : null;
      const asked = attempt.retryAfterMs === undefined ? null : new Date(now.getTime() + attempt.retryAfterMs);
      const due = scheduled === null ? null : asked !== null && asked > scheduled ? asked : scheduled;
      await tx.chatDelivery.update({
        where: { id },
        data: {
          attempts: due === null ? CHAT_MAX_ATTEMPTS : attempts,
          lastError: attempt.error.slice(0, 500),
          claimedUntil: null,
          ...(due === null ? {} : { nextAttemptAt: due }),
        },
      });
      if (due === null) abandoned += 1;
      else failed += 1;
    }
  });
  return { sent, failed, abandoned };
}

const base = (publicUrl: string) => publicUrl.replace(/\/$/, '');

/**
 * Posts runs waiting for review, changes waiting for a second administrator
 * and incidents to the alerts channel, once each, and prunes old chat rows.
 */
export async function runChatAlertsJob(
  payload: ChatJobPayload,
  options: { now?: Date; publicUrl?: string } = {},
): Promise<{ announced: number }> {
  const now = options.now ?? new Date();
  const url = (path: string) => `${base(options.publicUrl ?? '')}${path}`;

  const tenant = await prisma.tenant.findUnique({ where: { id: payload.tenantId }, select: { id: true } });
  if (tenant === null) return { announced: 0 };

  const announced = await withTenant(payload.tenantId, async (tx) => {
    const connection = await tx.chatConnection.findFirst();
    if (connection === null) return 0;
    const slackChannel =
      connection.slackEnabled && connection.slackAlertsChannel !== null ? connection.slackAlertsChannel : null;
    const teams = connection.teamsEnabled;
    if (slackChannel === null && !teams) return 0;
    const since = connection.alertsSince ?? connection.updatedAt;

    const alerts: ChatAlert[] = [];
    const runs = await tx.provisionRun.findMany({
      where: { status: { in: ['previewed', 'blocked'] }, startedAt: { gte: since } },
      include: { target: { select: { name: true } } },
      orderBy: { startedAt: 'asc' },
      take: 50,
    });
    for (const run of runs) {
      alerts.push({
        template: 'chat-run-review',
        key: `run:${run.id}`,
        vars: {
          targetName: run.target.name,
          summary: runAttentionSummary(run),
          url: url(`/admin/targets/${run.targetSystemId}/runs/${run.id}`),
        },
      });
    }

    const syncRuns = await tx.syncRun.findMany({
      where: {
        startedAt: { gte: since },
        OR: [
          { status: 'blocked', requiresConfirmation: true },
          { status: 'previewed', source: { autoApply: false } },
        ],
      },
      include: { source: { select: { name: true } } },
      orderBy: { startedAt: 'asc' },
      take: 50,
    });
    for (const run of syncRuns) {
      const reason = run.blockedReason?.split('; ')[0];
      alerts.push({
        template: 'chat-sync-review',
        key: `sync:${run.id}`,
        vars: {
          sourceName: run.source.name,
          summary: run.status === 'blocked' ? `Needs confirmation: ${reason ?? 'no reason recorded'}` : 'Ready to apply.',
          url: url(`/admin/sync-runs/${run.id}`),
        },
      });
    }

    const changes = await tx.privilegedChangeRequest.findMany({
      where: { status: 'pending', expiresAt: { gt: now }, requestedAt: { gte: since } },
      select: { id: true, summary: true },
      orderBy: { requestedAt: 'asc' },
      take: 50,
    });
    for (const change of changes) {
      alerts.push({
        template: 'chat-change-request',
        key: `change:${change.id}`,
        vars: { summary: change.summary, url: url('/admin/settings?tab=change-control') },
      });
    }

    // Incidents are conditions, not rows. An event kind is keyed by its last
    // occurrence, so a newer failure is posted again; a condition without a
    // time is keyed `open` and its key is dropped once it clears, so it is
    // posted again if it comes back.
    const incidents = await listIncidents(tx, now);
    const openKinds = new Set<string>();
    for (const incident of incidents) {
      if (incident.acknowledged !== null) continue;
      if (incident.lastAt !== null && incident.lastAt < since) continue;
      if (incident.lastAt === null) openKinds.add(incident.kind);
      alerts.push({
        template: 'chat-incident',
        key: `incident:${incident.kind}:${incident.lastAt?.toISOString() ?? 'open'}`,
        vars: { title: incident.title, detail: incident.detail, url: url(incident.href) },
      });
    }
    const conditionKeys = await tx.chatEventKey.findMany({
      where: { kind: 'alert', key: { startsWith: 'incident:', endsWith: ':open' } },
      select: { id: true, key: true },
    });
    const cleared = conditionKeys.filter((k) => !openKinds.has(k.key.split(':')[1]!));
    if (cleared.length > 0) await tx.chatEventKey.deleteMany({ where: { id: { in: cleared.map((k) => k.id) } } });

    return enqueueChatAlerts(tx, alerts, { slackChannel, teams }, now);
  });

  // Pruning in its own transaction: finished messages and spent keys past the
  // notification retention period, and link codes a day after they expired.
  await withTenant(payload.tenantId, async (tx) => {
    const policy = await readLifecyclePolicy(tx);
    const cutoff = new Date(now.getTime() - policy.notificationRetentionDays * 86_400_000);
    await tx.chatDelivery.deleteMany({
      where: { createdAt: { lt: cutoff }, OR: [{ sentAt: { not: null } }, { attempts: { gte: CHAT_MAX_ATTEMPTS } }] },
    });
    await tx.chatEventKey.deleteMany({ where: { createdAt: { lt: cutoff }, NOT: { key: { endsWith: ':open' } } } });
    await tx.chatLinkCode.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 86_400_000) } } });
  });

  return { announced };
}

export function registerChatJobs(
  scheduler: Scheduler,
  provider: MasterKeyProvider,
  options: { publicUrl: string; allowPrivateAddresses: boolean },
): void {
  scheduler.register<ChatJobPayload>(
    CHAT_DELIVER_JOB,
    async (payload) => {
      await runChatDeliveryJob(provider, payload, options);
    },
    DELIVERY_QUEUE,
  );
  scheduler.register<ChatJobPayload>(CHAT_ALERTS_JOB, async (payload) => {
    await runChatAlertsJob(payload, { publicUrl: options.publicUrl });
  });
}

/** Every minute for delivery, every five for the alert scan. Fixed, like webhooks. */
export async function applyChatSchedule(scheduler: Scheduler, tenantId: string): Promise<void> {
  await scheduler.schedule(CHAT_DELIVER_JOB, '* * * * *', { tenantId }, chatScheduleKey(tenantId, 'deliver'));
  await scheduler.schedule(CHAT_ALERTS_JOB, '*/5 * * * *', { tenantId }, chatScheduleKey(tenantId, 'alerts'));
}
