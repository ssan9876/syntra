import type { TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';

/**
 * Wrong second factors per user, counted across sign-ins.
 *
 * Whoever reaches the factor step already holds the password, and a new
 * attempt costs one more password check, so per-attempt limits alone leave
 * the factor open to as many guesses as the rate limits allow. This counts
 * consecutive wrong factors per user and locks factor verification for a
 * while every `FACTOR_LOCK_THRESHOLD` of them, doubling each time up to a day.
 * Always on, unlike the tenant's password lockout.
 *
 * A correct password does not clear it (`clearLockout` does not touch this
 * table). A correct factor does, and so does an administrator unlocking the
 * account.
 */
export const FACTOR_LOCK_THRESHOLD = 10;
const FIRST_LOCK_MINUTES = 15;
const LONGEST_LOCK_MINUTES = 24 * 60;
const MINUTE = 60_000;

/** When factor verification opens again for this user, or null if it is open. */
export async function factorLockedUntil(
  tx: TenantClient,
  userId: string,
  now: Date,
): Promise<Date | null> {
  const row = await tx.factorLockout.findUnique({
    where: { userId },
    select: { lockedUntil: true },
  });
  if (!row?.lockedUntil || row.lockedUntil <= now) return null;
  return row.lockedUntil;
}

/** How long the lock after `failedCount` consecutive failures lasts, in minutes. */
export function factorLockMinutes(failedCount: number): number | null {
  if (failedCount <= 0 || failedCount % FACTOR_LOCK_THRESHOLD !== 0) return null;
  const locks = failedCount / FACTOR_LOCK_THRESHOLD;
  return Math.min(FIRST_LOCK_MINUTES * 2 ** (locks - 1), LONGEST_LOCK_MINUTES);
}

/**
 * Counts one wrong factor and locks when it reaches a multiple of the
 * threshold. Returns the new lock's end, or null when this failure did not
 * lock.
 */
export async function recordFactorFailure(
  tx: TenantClient,
  input: { tenantId: string; userId: string; sourceIp: string | null; now: Date },
): Promise<Date | null> {
  const { tenantId, userId, now } = input;
  // Serialises concurrent failures for one user, as `recordFailure` does.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`factor:${userId}`}))`;

  const row = await tx.factorLockout.upsert({
    where: { userId },
    create: { tenantId, userId, failedCount: 1, lastFailedAt: now },
    update: { failedCount: { increment: 1 }, lastFailedAt: now },
  });

  const minutes = factorLockMinutes(row.failedCount);
  if (minutes === null) return null;

  const lockedUntil = new Date(now.getTime() + minutes * MINUTE);
  await tx.factorLockout.update({ where: { userId }, data: { lockedUntil } });
  await recordEvent(tx, {
    actorUserId: userId,
    action: 'auth.factor_lockout',
    targetType: 'User',
    targetId: userId,
    outcome: 'failure',
    sourceIp: input.sourceIp,
    payload: { failedCount: row.failedCount, lockedUntil: lockedUntil.toISOString() },
  });
  return lockedUntil;
}

/** Forgets the user's wrong factors. On a correct factor, and on an administrator's unlock. */
export async function clearFactorLockout(tx: TenantClient, userId: string): Promise<void> {
  await tx.factorLockout.deleteMany({ where: { userId } });
}
