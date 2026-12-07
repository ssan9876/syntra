import type { TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { WEBHOOK_MAX_ATTEMPTS } from '../notify/webhook-retry.js';

/**
 * SAML single logout propagation: telling the OTHER service providers.
 *
 * When a Syntra session ends, every SAML application that session signed into
 * still holds a session of its own. Each one that has a single logout endpoint
 * and has not been switched out of propagation gets a `LogoutDelivery` row,
 * in the queue the OIDC back-channel logout already uses:
 *
 * - **back-channel**, when the application has a SOAP endpoint: the delivery
 *   job posts a signed LogoutRequest, with the webhook retry policy;
 * - **front-channel**, when it has only an HTTP-Redirect or HTTP-POST
 *   endpoint: the browser that is signing out carries a signed LogoutRequest
 *   to it, one application at a time (`SamlLogoutChain`). With no browser
 *   (an administrator's revoke, a deactivation, a password reset) the row is
 *   closed as skipped, so the gap is recorded rather than silent.
 *
 * The rows hold who signed out (NameID and SessionIndex from the SSO session)
 * and never the message: the message is built and signed at send time, where
 * the tenant's SAML key is loaded, exactly as the OIDC logout token is.
 */

/** How long a browser sign-out may take, start to finish. */
export const SAML_LOGOUT_CHAIN_TTL_MS = 2 * 60_000;

/** Front-channel applications one browser sign-out visits, at most. */
export const SAML_FRONT_CHANNEL_MAX_HOPS = 8;

export const SKIPPED_NO_BROWSER = 'Skipped: no browser to carry a front-channel logout.';
export const FAILED_NO_ANSWER = 'No LogoutResponse came back.';
export const FAILED_TIMED_OUT = 'Sign-out timed out before a LogoutResponse came back.';
export const FAILED_NOT_REACHED = 'Not sent: sign-out timed out first.';
export const failedTooManyHops = (max: number) =>
  `Not sent: more than ${max} applications use front-channel logout.`;

export interface SamlLogoutCounts {
  back: number;
  front: number;
  skipped: number;
}

/**
 * Queues a logout for every SAML application the ended sessions signed into.
 *
 * `sessionIds` are the sessions that just ended. Their open SSO rows are
 * closed here, and each becomes one delivery. A row for an application with
 * no single logout endpoint, or with propagation switched off, is closed and
 * nothing is sent: that is the behaviour before propagation existed.
 *
 * `chainId` names the browser sign-out front-channel rows attach to; null
 * means there is no browser, and those rows are recorded as skipped.
 *
 * In the caller's transaction, like `enqueueLogoutDeliveries`.
 */
export async function enqueueSamlLogouts(
  tx: TenantClient,
  tenantId: string,
  input: {
    userId: string;
    sessionIds: string[];
    chainId: string | null;
    now?: Date;
  },
): Promise<SamlLogoutCounts> {
  const counts: SamlLogoutCounts = { back: 0, front: 0, skipped: 0 };
  if (input.sessionIds.length === 0) return counts;
  const now = input.now ?? new Date();

  const open = await tx.samlSsoSession.findMany({
    where: { sessionId: { in: input.sessionIds }, endedAt: null },
    orderBy: { createdAt: 'asc' },
  });
  if (open.length === 0) return counts;

  await tx.samlSsoSession.updateMany({
    where: { id: { in: open.map((row) => row.id) }, endedAt: null },
    data: { endedAt: now },
  });

  const configs = await tx.samlConfig.findMany({
    where: { applicationId: { in: [...new Set(open.map((row) => row.applicationId))] } },
    select: {
      id: true,
      applicationId: true,
      spEntityId: true,
      sloUrl: true,
      sloSoapUrl: true,
      sloPropagate: true,
    },
  });
  const byApplication = new Map(configs.map((c) => [c.applicationId, c]));

  for (const sso of open) {
    const config = byApplication.get(sso.applicationId);
    if (!config || !config.sloPropagate) continue;

    const base = {
      tenantId,
      samlConfigId: config.id,
      userId: input.userId,
      sessionId: sso.sessionId,
      nameId: sso.nameId,
      sessionIndex: sso.sessionIndex,
    };

    if (config.sloSoapUrl) {
      await tx.logoutDelivery.create({
        data: { ...base, channel: 'back', nextAttemptAt: now },
      });
      counts.back += 1;
      continue;
    }
    if (!config.sloUrl) continue;

    if (input.chainId !== null) {
      // Due at the chain's deadline: that is when the delivery job closes it
      // if the browser never got there.
      await tx.logoutDelivery.create({
        data: {
          ...base,
          channel: 'front',
          chainId: input.chainId,
          nextAttemptAt: new Date(now.getTime() + SAML_LOGOUT_CHAIN_TTL_MS),
        },
      });
      counts.front += 1;
      continue;
    }

    const row = await tx.logoutDelivery.create({
      data: {
        ...base,
        channel: 'front',
        skipped: true,
        attempts: WEBHOOK_MAX_ATTEMPTS,
        lastError: SKIPPED_NO_BROWSER,
        nextAttemptAt: now,
      },
    });
    await recordEvent(tx, {
      actorUserId: null,
      action: 'saml.logout_skipped',
      targetType: 'Application',
      targetId: config.applicationId,
      outcome: 'failure',
      sourceIp: null,
      payload: {
        deliveryId: row.id,
        userId: input.userId,
        spEntityId: config.spEntityId,
        channel: 'front',
        reason: SKIPPED_NO_BROWSER,
      },
    });
    counts.skipped += 1;
  }

  return counts;
}

/** The audit event for a delivery that reached its end, either way. */
export async function recordSamlLogoutOutcome(
  tx: TenantClient,
  input: {
    deliveryId: string;
    applicationId: string;
    spEntityId: string;
    userId: string;
    channel: 'back' | 'front';
    delivered: boolean;
    error: string | null;
    sourceIp?: string | null;
  },
): Promise<void> {
  await recordEvent(tx, {
    actorUserId: null,
    action: input.delivered ? 'saml.logout_delivered' : 'saml.logout_failed',
    targetType: 'Application',
    targetId: input.applicationId,
    outcome: input.delivered ? 'success' : 'failure',
    sourceIp: input.sourceIp ?? null,
    payload: {
      deliveryId: input.deliveryId,
      userId: input.userId,
      spEntityId: input.spEntityId,
      channel: input.channel,
      ...(input.error === null ? {} : { error: input.error }),
    },
  });
}

// ---- the browser sign-out ---------------------------------------------------

export interface SamlLogoutChainRecord {
  id: string;
  userId: string;
  sessionId: string | null;
  browserBinding: string;
  initiatorApplicationId: string | null;
  initiatorRequestId: string | null;
  relayState: string | null;
  expiresAt: Date;
  finishedAt: Date | null;
}

export async function createSamlLogoutChain(
  tx: TenantClient,
  tenantId: string,
  input: {
    id: string;
    userId: string;
    sessionId: string | null;
    browserBinding: string;
    initiator?: { applicationId: string; requestId: string; relayState: string | null };
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  await tx.samlLogoutChain.create({
    data: {
      id: input.id,
      tenantId,
      userId: input.userId,
      sessionId: input.sessionId,
      browserBinding: input.browserBinding,
      initiatorApplicationId: input.initiator?.applicationId ?? null,
      initiatorRequestId: input.initiator?.requestId ?? null,
      relayState: input.initiator?.relayState ?? null,
      expiresAt: new Date(now.getTime() + SAML_LOGOUT_CHAIN_TTL_MS),
    },
  });
}

/**
 * The chain, if this browser started it. A chain started by another browser
 * reads as absent, so a chain id on its own is not something anybody else can
 * drive.
 */
export async function findSamlLogoutChain(
  tx: TenantClient,
  chainId: string,
  browserBinding: string | null,
): Promise<SamlLogoutChainRecord | null> {
  if (browserBinding === null) return null;
  const row = await tx.samlLogoutChain.findUnique({ where: { id: chainId } });
  if (!row || row.browserBinding !== browserBinding) return null;
  return row;
}

/** A front-channel row that is open: neither delivered nor closed. */
const openRow = { deliveredAt: null, attempts: { lt: WEBHOOK_MAX_ATTEMPTS } };

async function closeRows(
  tx: TenantClient,
  rows: { id: string; userId: string; samlConfig: { applicationId: string; spEntityId: string } | null }[],
  error: string,
  sourceIp: string | null,
): Promise<void> {
  for (const row of rows) {
    const { count } = await tx.logoutDelivery.updateMany({
      where: { id: row.id, ...openRow },
      data: { attempts: WEBHOOK_MAX_ATTEMPTS, lastError: error, claimedUntil: null },
    });
    if (count === 0 || row.samlConfig === null) continue;
    await recordSamlLogoutOutcome(tx, {
      deliveryId: row.id,
      applicationId: row.samlConfig.applicationId,
      spEntityId: row.samlConfig.spEntityId,
      userId: row.userId,
      channel: 'front',
      delivered: false,
      error,
      sourceIp,
    });
  }
}

const withConfig = {
  samlConfig: { select: { applicationId: true, spEntityId: true } },
} as const;

export interface FrontChannelHop {
  deliveryId: string;
  applicationId: string;
  nameId: string;
  sessionIndex: string;
}

/**
 * The next application this browser sign-out visits, or null when there is
 * none left.
 *
 * A row already sent and still open when the browser comes back here means
 * the service provider sent the browser back without a LogoutResponse, or the
 * browser left: it is closed as failed. Past the hop limit, the rest are
 * closed as not sent.
 */
export async function nextFrontChannelHop(
  tx: TenantClient,
  chainId: string,
  sourceIp: string | null,
): Promise<FrontChannelHop | null> {
  const rows = await tx.logoutDelivery.findMany({
    where: { chainId, channel: 'front' },
    orderBy: { createdAt: 'asc' },
    include: withConfig,
  });

  const unanswered = rows.filter((r) => r.deliveredAt === null && r.attempts === 1);
  await closeRows(tx, unanswered, FAILED_NO_ANSWER, sourceIp);

  const sent = rows.filter((r) => r.requestId !== null).length;
  const queued = rows.filter((r) => r.deliveredAt === null && r.attempts === 0);
  if (queued.length === 0) return null;
  if (sent >= SAML_FRONT_CHANNEL_MAX_HOPS) {
    await closeRows(tx, queued, failedTooManyHops(SAML_FRONT_CHANNEL_MAX_HOPS), sourceIp);
    return null;
  }

  const next = queued[0]!;
  if (next.samlConfig === null || next.nameId === null || next.sessionIndex === null) {
    await closeRows(tx, [next], 'Not sent: the service provider is no longer configured.', sourceIp);
    return nextFrontChannelHop(tx, chainId, sourceIp);
  }
  return {
    deliveryId: next.id,
    applicationId: next.samlConfig.applicationId,
    nameId: next.nameId,
    sessionIndex: next.sessionIndex,
  };
}

/**
 * Marks a hop as sent, with the ID of the LogoutRequest it carries. False when
 * another request got there first.
 */
export async function markFrontChannelHopSent(
  tx: TenantClient,
  deliveryId: string,
  requestId: string,
): Promise<boolean> {
  const { count } = await tx.logoutDelivery.updateMany({
    where: { id: deliveryId, attempts: 0, deliveredAt: null },
    data: { attempts: 1, requestId },
  });
  return count === 1;
}

/** The open front-channel delivery a LogoutResponse answers, by its InResponseTo. */
export async function findFrontChannelDelivery(tx: TenantClient, requestId: string) {
  return tx.logoutDelivery.findFirst({
    where: { requestId, channel: 'front', ...openRow },
    include: withConfig,
  });
}

/** Records what came back for one hop. */
export async function recordFrontChannelAnswer(
  tx: TenantClient,
  input: {
    deliveryId: string;
    delivered: boolean;
    error: string | null;
    sourceIp: string | null;
    now?: Date;
  },
): Promise<void> {
  const row = await tx.logoutDelivery.findFirst({
    where: { id: input.deliveryId, ...openRow },
    include: withConfig,
  });
  if (!row || row.samlConfig === null) return;
  if (!input.delivered) {
    await closeRows(tx, [row], input.error ?? FAILED_NO_ANSWER, input.sourceIp);
    return;
  }
  const { count } = await tx.logoutDelivery.updateMany({
    where: { id: row.id, ...openRow },
    data: { deliveredAt: input.now ?? new Date(), lastError: null },
  });
  if (count === 0) return;
  await recordSamlLogoutOutcome(tx, {
    deliveryId: row.id,
    applicationId: row.samlConfig.applicationId,
    spEntityId: row.samlConfig.spEntityId,
    userId: row.userId,
    channel: 'front',
    delivered: true,
    error: null,
    sourceIp: input.sourceIp,
  });
}

export interface ChainOutcome {
  /** Applications this sign-out did not reach, by id. */
  notSignedOut: string[];
}

/**
 * Ends a browser sign-out. Whatever is still open is closed as failed: a hop
 * that was sent and not answered, and any not yet sent.
 */
export async function finishSamlLogoutChain(
  tx: TenantClient,
  chainId: string,
  sourceIp: string | null,
  now: Date = new Date(),
): Promise<ChainOutcome> {
  const rows = await tx.logoutDelivery.findMany({
    where: { chainId, channel: 'front' },
    orderBy: { createdAt: 'asc' },
    include: withConfig,
  });
  const open = rows.filter((r) => r.deliveredAt === null && r.attempts < WEBHOOK_MAX_ATTEMPTS);
  await closeRows(tx, open.filter((r) => r.attempts > 0), FAILED_TIMED_OUT, sourceIp);
  await closeRows(tx, open.filter((r) => r.attempts === 0), FAILED_NOT_REACHED, sourceIp);
  await tx.samlLogoutChain.updateMany({
    where: { id: chainId, finishedAt: null },
    data: { finishedAt: now },
  });
  return {
    notSignedOut: [
      ...new Set(
        rows
          .filter((r) => r.deliveredAt === null && r.samlConfig !== null)
          .map((r) => r.samlConfig!.applicationId),
      ),
    ],
  };
}

/**
 * Closes front-channel rows whose browser sign-out ran out of time without
 * coming back. Run by the delivery job, so a browser that never returned from
 * a service provider still leaves a recorded failure behind.
 */
export async function closeExpiredFrontChannel(
  tx: TenantClient,
  now: Date,
): Promise<number> {
  const rows = await tx.logoutDelivery.findMany({
    where: { channel: 'front', ...openRow, nextAttemptAt: { lt: now } },
    include: withConfig,
    take: 500,
  });
  await closeRows(tx, rows.filter((r) => r.attempts > 0), FAILED_TIMED_OUT, null);
  await closeRows(tx, rows.filter((r) => r.attempts === 0), FAILED_NOT_REACHED, null);
  return rows.length;
}
