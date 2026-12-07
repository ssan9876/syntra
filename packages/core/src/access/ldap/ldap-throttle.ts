import { createHash } from 'node:crypto';
import type { TenantClient } from '@syntra/db';
import { recordEvent } from '../../audit/audit-service.js';

/**
 * The LDAP bind throttle: failed binds counted per login on one application,
 * and per client address, apart from the account lockout.
 *
 * A key that reaches its threshold inside the window is blocked, for a time
 * that doubles with each trip up to an hour. While blocked, a bind on that key
 * with anything but an app-password-shaped value is answered `busy` without
 * checking it; an app password is still checked. It touches LDAP binds
 * only: portal sign-in never reads it, and an LDAP failure never counts
 * toward `LoginLockout`.
 */
export const LDAP_THROTTLE = {
  loginThreshold: 5,
  addressThreshold: 20,
  windowMs: 15 * 60_000,
  firstBlockMs: 60_000,
  maxBlockMs: 60 * 60_000,
  /** A key quiet this long starts again at the first block. */
  forgetAfterMs: 24 * 60 * 60_000,
} as const;

export type ThrottleScope = 'login' | 'address';

export interface ThrottleKeys {
  login: string;
  address: string;
}

const digest = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Hashed, so the table holds neither the login nor the address. */
export function ldapThrottleKeys(input: { login: string; applicationId: string; sourceIp: string | null }): ThrottleKeys {
  return {
    login: digest(`login|${input.applicationId}|${input.login.toLowerCase()}`),
    address: digest(`address|${input.sourceIp ?? 'unknown'}`),
  };
}

/** How long the next block lasts, after `level` earlier trips. */
export function blockDurationMs(level: number): number {
  return Math.min(LDAP_THROTTLE.firstBlockMs * 2 ** Math.min(level, 16), LDAP_THROTTLE.maxBlockMs);
}

/** The time either key stays blocked, or null when neither is. */
export async function ldapThrottleBlockedUntil(tx: TenantClient, keys: ThrottleKeys, now: Date): Promise<Date | null> {
  const rows = await tx.ldapBindThrottle.findMany({
    where: { key: { in: [keys.login, keys.address] }, blockedUntil: { gt: now } },
    select: { blockedUntil: true },
  });
  const times = rows.flatMap((r) => (r.blockedUntil ? [r.blockedUntil.getTime()] : []));
  return times.length === 0 ? null : new Date(Math.max(...times));
}

async function count(
  tx: TenantClient,
  input: { tenantId: string; key: string; threshold: number; now: Date },
): Promise<{ trippedUntil: Date; level: number } | null> {
  const { key, now } = input;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ldap-throttle|${key}`}))`;
  const row = await tx.ldapBindThrottle.findUnique({ where: { tenantId_key: { tenantId: input.tenantId, key } } });
  if (row?.blockedUntil && row.blockedUntil > now) return null;

  const quietFor = row ? now.getTime() - row.updatedAt.getTime() : Infinity;
  const level = row && quietFor < LDAP_THROTTLE.forgetAfterMs ? row.level : 0;
  const inWindow = row && now.getTime() - row.windowStartAt.getTime() < LDAP_THROTTLE.windowMs && !row.blockedUntil;
  const failures = (inWindow ? row.failures : 0) + 1;
  const windowStartAt = inWindow ? row.windowStartAt : now;

  if (failures >= input.threshold) {
    const blockedUntil = new Date(now.getTime() + blockDurationMs(level));
    await tx.ldapBindThrottle.upsert({
      where: { tenantId_key: { tenantId: input.tenantId, key } },
      create: { tenantId: input.tenantId, key, failures: 0, windowStartAt: now, blockedUntil, level: level + 1 },
      update: { failures: 0, windowStartAt: now, blockedUntil, level: level + 1 },
    });
    return { trippedUntil: blockedUntil, level: level + 1 };
  }
  await tx.ldapBindThrottle.upsert({
    where: { tenantId_key: { tenantId: input.tenantId, key } },
    create: { tenantId: input.tenantId, key, failures, windowStartAt, level },
    update: { failures, windowStartAt, level, blockedUntil: null },
  });
  return null;
}

/**
 * Counts one failed bind on both keys. A key that trips is audited once, as
 * `ldap.bind_throttled`; the attempts it then refuses are not.
 */
export async function recordLdapBindFailure(
  tx: TenantClient,
  input: {
    tenantId: string;
    keys: ThrottleKeys;
    applicationId: string;
    login: string;
    userId: string | null;
    sourceIp: string | null;
    now: Date;
    /** The audit action for a trip. RADIUS uses `radius.auth_throttled`. */
    action?: string;
  },
): Promise<void> {
  const scopes: [ThrottleScope, string, number][] = [
    ['login', input.keys.login, LDAP_THROTTLE.loginThreshold],
    ['address', input.keys.address, LDAP_THROTTLE.addressThreshold],
  ];
  for (const [scope, key, threshold] of scopes) {
    const tripped = await count(tx, { tenantId: input.tenantId, key, threshold, now: input.now });
    if (!tripped) continue;
    await recordEvent(tx, {
      actorUserId: input.userId,
      action: input.action ?? 'ldap.bind_throttled',
      targetType: 'Application',
      targetId: input.applicationId,
      outcome: 'failure',
      sourceIp: input.sourceIp,
      payload: {
        scope,
        ...(scope === 'login' ? { login: input.login } : {}),
        blockedUntil: tripped.trippedUntil.toISOString(),
        level: tripped.level,
      },
    });
  }
  // Rows nobody has touched for a day and that block nothing are history.
  await tx.ldapBindThrottle.deleteMany({
    where: {
      updatedAt: { lt: new Date(input.now.getTime() - LDAP_THROTTLE.forgetAfterMs) },
      OR: [{ blockedUntil: null }, { blockedUntil: { lt: input.now } }],
    },
  });
}

/**
 * A successful bind ends the run of failures on its login key. The level
 * stays, so a key that keeps tripping keeps doubling; it lapses after a quiet
 * day. The account lockout is not touched.
 */
export async function clearLdapBindFailures(tx: TenantClient, keys: ThrottleKeys): Promise<void> {
  await tx.ldapBindThrottle.updateMany({ where: { key: keys.login, failures: { gt: 0 } }, data: { failures: 0 } });
}
