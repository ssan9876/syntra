import { createHash, randomInt } from 'node:crypto';
import type { TenantClient } from '@syntra/db';
import { currentTenant } from '../tenant-context.js';

/**
 * Connecting a chat account to a Syntra account.
 *
 * ONE direction only: Syntra issues a code to the person signed in to Syntra,
 * and the person types it into Slack (`/syntra link <code>`), which reaches us
 * as a request signed by Slack naming the Slack user who typed it. The
 * reverse -- Slack hands out a link that is opened in Syntra -- lets somebody
 * send their link to a colleague and connect their own Slack account to the
 * colleague's Syntra account, which would let them approve as the colleague.
 * With this direction, the worst a tricked person can do is connect their own
 * Slack to somebody else's Syntra account, which gives the trickster nothing.
 */

/** How long a code works. */
export const LINK_CODE_TTL_MS = 10 * 60_000;

/** No 0/O, 1/I/L: the code is read off one screen and typed into another. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;

export function normaliseLinkCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashCode(tenantId: string, code: string): string {
  return createHash('sha256').update(`${tenantId}:${normaliseLinkCode(code)}`).digest('hex');
}

/**
 * A fresh code for this person, shown once. Any earlier unused code of
 * theirs stops working.
 */
export async function issueLinkCode(
  tx: TenantClient,
  userId: string,
  now: Date = new Date(),
): Promise<{ code: string; expiresAt: Date }> {
  const tenantId = await currentTenant(tx);
  let raw = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) raw += ALPHABET[randomInt(ALPHABET.length)];
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
  const expiresAt = new Date(now.getTime() + LINK_CODE_TTL_MS);
  await tx.chatLinkCode.deleteMany({ where: { userId } });
  await tx.chatLinkCode.create({ data: { tenantId, userId, codeHash: hashCode(tenantId, code), expiresAt } });
  return { code, expiresAt };
}

export type LinkOutcome =
  | { ok: true; userId: string; login: string; replaced: boolean }
  | { ok: false; reason: 'invalid-code' | 'account-inactive' | 'already-linked'; login?: string };

/**
 * Spends a code typed by a Slack user, and connects that Slack user to the
 * code's owner. The caller has already verified the request's Slack signature
 * and workspace.
 */
export async function linkFromCode(
  tx: TenantClient,
  input: { code: string; teamId: string; slackUserId: string },
  now: Date = new Date(),
): Promise<LinkOutcome> {
  const tenantId = await currentTenant(tx);
  if (normaliseLinkCode(input.code).length !== CODE_LENGTH) return { ok: false, reason: 'invalid-code' };

  // Spent in one statement, so a code typed twice at once links once.
  const spent = await tx.chatLinkCode.updateMany({
    where: { codeHash: hashCode(tenantId, input.code), usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  if (spent.count === 0) return { ok: false, reason: 'invalid-code' };
  const row = await tx.chatLinkCode.findFirstOrThrow({ where: { codeHash: hashCode(tenantId, input.code) } });
  const user = await tx.user.findUniqueOrThrow({ where: { id: row.userId }, select: { id: true, login: true, status: true } });
  if (user.status !== 'active') return { ok: false, reason: 'account-inactive' };

  const taken = await tx.chatAccountLink.findFirst({
    where: { provider: 'slack', teamId: input.teamId, externalUserId: input.slackUserId },
    include: { user: { select: { login: true } } },
  });
  if (taken !== null && taken.userId !== user.id) {
    return { ok: false, reason: 'already-linked', login: taken.user.login };
  }

  const existing = await tx.chatAccountLink.findFirst({ where: { userId: user.id, provider: 'slack' } });
  if (existing !== null) await tx.chatAccountLink.delete({ where: { id: existing.id } });
  await tx.chatAccountLink.create({
    data: { tenantId, userId: user.id, provider: 'slack', teamId: input.teamId, externalUserId: input.slackUserId },
  });
  return { ok: true, userId: user.id, login: user.login, replaced: existing !== null };
}

export interface ChatLinkView {
  provider: 'slack';
  teamId: string;
  externalUserId: string;
  createdAt: Date;
}

export async function findChatLink(tx: TenantClient, userId: string): Promise<ChatLinkView | null> {
  const row = await tx.chatAccountLink.findFirst({ where: { userId, provider: 'slack' } });
  return row === null
    ? null
    : { provider: 'slack', teamId: row.teamId, externalUserId: row.externalUserId, createdAt: row.createdAt };
}

/** The Syntra account a Slack user connected, in the workspace the request came from. */
export async function userForSlack(
  tx: TenantClient,
  teamId: string,
  slackUserId: string,
): Promise<{ userId: string; personId: string | null; status: string; login: string } | null> {
  const link = await tx.chatAccountLink.findFirst({
    where: { provider: 'slack', teamId, externalUserId: slackUserId },
    include: { user: { select: { id: true, personId: true, status: true, login: true } } },
  });
  if (link === null) return null;
  return { userId: link.user.id, personId: link.user.personId, status: link.user.status, login: link.user.login };
}

export async function unlinkChat(tx: TenantClient, userId: string): Promise<boolean> {
  const removed = await tx.chatAccountLink.deleteMany({ where: { userId, provider: 'slack' } });
  return removed.count > 0;
}

export interface NotificationPreferenceView {
  mode: 'immediate' | 'daily';
  chat: boolean;
}

export async function readNotificationPreference(tx: TenantClient, userId: string): Promise<NotificationPreferenceView> {
  const row = await tx.notificationPreference.findUnique({ where: { userId } });
  return { mode: row?.mode === 'daily' ? 'daily' : 'immediate', chat: row?.chat ?? false };
}

export async function saveNotificationPreference(
  tx: TenantClient,
  userId: string,
  patch: { mode?: 'immediate' | 'daily' | undefined; chat?: boolean | undefined },
): Promise<NotificationPreferenceView> {
  const tenantId = await currentTenant(tx);
  const data = {
    ...(patch.mode === undefined ? {} : { mode: patch.mode }),
    ...(patch.chat === undefined ? {} : { chat: patch.chat }),
  };
  await tx.notificationPreference.upsert({
    where: { userId },
    create: { tenantId, userId, ...data },
    update: data,
  });
  return readNotificationPreference(tx, userId);
}
