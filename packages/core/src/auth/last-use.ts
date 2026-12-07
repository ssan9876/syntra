import { withTenant, type TenantClient } from '@syntra/db';

/**
 * How stale a last-use time may be before another write is worth it.
 *
 * Dormancy is measured in days, so an hour of slack costs nothing, and it
 * keeps a busy account to one write an hour however often it signs in. The
 * same shape as `SESSION_TOUCH_INTERVAL_MS`: a conditional update that matches
 * no row when the stored time is fresh, so the common case writes nothing.
 */
export const LAST_USE_TOUCH_INTERVAL_MS = 3_600_000;

export interface AccountUse {
  userId: string;
  /** The application the allow was for; null for a sign-in to Syntra itself. */
  applicationId: string | null;
  now: Date;
}

/**
 * Records that an account was used, and which application it opened.
 *
 * Two statements per table, neither of which writes when the stored time is
 * fresh: an UPDATE guarded on the time being older than the interval, then an
 * INSERT ... ON CONFLICT DO NOTHING for an account or assignment never seen.
 */
export async function touchAccountUse(tx: TenantClient, tenantId: string, use: AccountUse): Promise<void> {
  const threshold = new Date(use.now.getTime() - LAST_USE_TOUCH_INTERVAL_MS);

  const signIn = await tx.userLastSignIn.updateMany({
    where: { userId: use.userId, lastSignInAt: { lt: threshold } },
    data: { lastSignInAt: use.now },
  });
  if (signIn.count === 0) {
    await tx.userLastSignIn.createMany({
      data: [{ tenantId, userId: use.userId, lastSignInAt: use.now }],
      skipDuplicates: true,
    });
  }

  if (use.applicationId === null) return;
  const launch = await tx.applicationUsage.updateMany({
    where: {
      userId: use.userId,
      applicationId: use.applicationId,
      OR: [{ lastLaunchedAt: null }, { lastLaunchedAt: { lt: threshold } }],
    },
    data: { lastLaunchedAt: use.now },
  });
  if (launch.count === 0) {
    await tx.applicationUsage.createMany({
      data: [
        {
          tenantId,
          userId: use.userId,
          applicationId: use.applicationId,
          assignedSeenAt: use.now,
          lastLaunchedAt: use.now,
        },
      ],
      skipDuplicates: true,
    });
  }
}

/**
 * `touchAccountUse` in its own transaction, after the decision has committed.
 *
 * Never throws. Last use is bookkeeping for reviews and dormancy findings; a
 * failure here must not turn an allowed sign-in into an error page, so it is
 * logged with the ids and dropped.
 */
export async function noteAccountUse(tenantId: string, use: AccountUse): Promise<void> {
  try {
    await withTenant(tenantId, (tx) => touchAccountUse(tx, tenantId, use));
  } catch (cause) {
    console.warn('last-use write failed', {
      tenantId,
      userId: use.userId,
      applicationId: use.applicationId,
      cause: cause instanceof Error ? cause.message : String(cause),
    });
  }
}
