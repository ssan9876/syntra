import type { Prisma, TenantClient } from '@syntra/db';
import { currentTenant } from '../tenant-context.js';
import { isPersonalChatTemplate, type ChatAlertTemplate } from './messages.js';

/**
 * One notification as `enqueueOutbox` was handed it.
 *
 * Its own shape rather than `OutboxDraft`: `automate/notify.ts` imports this
 * module, so this module must not import that one.
 */
export interface ChatDraftInput {
  template: string;
  vars: Record<string, string>;
  requestId: string | null;
  userId: string | null;
}

/**
 * Writes a Slack copy of each notification for the recipients who asked for
 * one and connected Slack. Sends nothing.
 *
 * A tenant with Slack off costs one indexed read. Recipients who chose a daily
 * email summary still get chat at once: the summary is a preference about
 * their inbox.
 */
export async function enqueueChat(
  tx: TenantClient,
  drafts: readonly ChatDraftInput[],
  now: Date = new Date(),
): Promise<number> {
  const relevant = drafts.filter((d) => d.userId !== null && isPersonalChatTemplate(d.template));
  if (relevant.length === 0) return 0;
  const connection = await tx.chatConnection.findFirst({ select: { slackEnabled: true, slackTeamId: true } });
  if (!connection?.slackEnabled || connection.slackTeamId === null) return 0;

  const userIds = [...new Set(relevant.map((d) => d.userId!))];
  const wanted = await tx.notificationPreference.findMany({
    where: { userId: { in: userIds }, chat: true },
    select: { userId: true },
  });
  if (wanted.length === 0) return 0;
  const links = await tx.chatAccountLink.findMany({
    where: {
      userId: { in: wanted.map((w) => w.userId) },
      provider: 'slack',
      teamId: connection.slackTeamId,
    },
    select: { userId: true, externalUserId: true },
  });
  const slackUser = new Map(links.map((l) => [l.userId, l.externalUserId]));

  const tenantId = await currentTenant(tx);
  const rows = relevant
    .filter((d) => slackUser.has(d.userId!))
    .map((d) => ({
      tenantId,
      provider: 'slack',
      kind: 'direct',
      userId: d.userId,
      destination: slackUser.get(d.userId!)!,
      template: d.template,
      vars: d.vars,
      requestId: d.requestId,
      nextAttemptAt: now,
    }));
  if (rows.length === 0) return 0;
  await tx.chatDelivery.createMany({ data: rows });
  return rows.length;
}

export interface ChatAlert {
  template: ChatAlertTemplate;
  /** Unique per thing announced, so it is announced once. */
  key: string;
  vars: Record<string, string>;
}

/**
 * Writes a channel message per provider for each alert not posted before.
 * Returns how many alerts were new.
 */
export async function enqueueChatAlerts(
  tx: TenantClient,
  alerts: readonly ChatAlert[],
  destinations: { slackChannel: string | null; teams: boolean },
  now: Date = new Date(),
): Promise<number> {
  if (alerts.length === 0 || (destinations.slackChannel === null && !destinations.teams)) return 0;
  const tenantId = await currentTenant(tx);
  const known = await tx.chatEventKey.findMany({
    where: { kind: 'alert', key: { in: alerts.map((a) => a.key) } },
    select: { key: true },
  });
  const seen = new Set(known.map((k) => k.key));
  const fresh = alerts.filter((a) => !seen.has(a.key));
  if (fresh.length === 0) return 0;

  await tx.chatEventKey.createMany({
    data: fresh.map((a) => ({ tenantId, kind: 'alert', key: a.key })),
    skipDuplicates: true,
  });
  const rows: Prisma.ChatDeliveryCreateManyInput[] = [];
  for (const alert of fresh) {
    if (destinations.slackChannel !== null) {
      rows.push({
        tenantId,
        provider: 'slack',
        kind: 'channel',
        destination: destinations.slackChannel,
        template: alert.template,
        vars: alert.vars,
        nextAttemptAt: now,
      });
    }
    if (destinations.teams) {
      rows.push({
        tenantId,
        provider: 'teams',
        kind: 'channel',
        destination: '',
        template: alert.template,
        vars: alert.vars,
        nextAttemptAt: now,
      });
    }
  }
  await tx.chatDelivery.createMany({ data: rows });
  return fresh.length;
}
