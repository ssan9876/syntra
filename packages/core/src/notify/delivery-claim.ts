import { Prisma } from '@syntra/db';

/**
 * How long a sender holds the rows it claimed: the mail outbox, webhook and
 * back-channel logout deliveries.
 *
 * Longer than a whole batch can take (100 deliveries at a 10-second timeout
 * is under 17 minutes), so a pass still sending never loses its rows to a
 * second pass. A pass that dies leaves its rows claimed until this runs out,
 * then the next pass takes them.
 */
export const DELIVERY_CLAIM_MS = 30 * 60_000;

/** A `TIMESTAMP(3)` column's UTC value for `date`, for raw SQL. */
export function utcTimestamp(date: Date): Prisma.Sql {
  return Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;
}

/** When a claim taken at `now` runs out. */
export function claimExpiry(now: Date): Date {
  return new Date(now.getTime() + DELIVERY_CLAIM_MS);
}
