import type { TenantClient } from '@syntra/db';
import { LDAP_THROTTLE, ldapThrottleKeys, type ThrottleScope } from './ldap-throttle.js';

/** Binds listed on an LDAP application's page. The audit log holds the rest. */
export const LDAP_RECENT_BINDS = 10;

export interface LdapRecentBind {
  /** The audit event's id. */
  id: string;
  occurredAt: Date;
  login: string | null;
  accountKind: 'person' | 'service' | null;
  sourceIp: string | null;
  outcome: 'success' | 'failure';
  /** Why a bind was refused; null for a bind that succeeded. */
  reason: string | null;
  /** What a successful bind presented; null for a refused one. */
  credential: 'app_password' | 'primary_password' | null;
}

export interface LdapBindBlock {
  scope: ThrottleScope;
  /** The blocked login, for scope `login`. */
  login: string | null;
  /** The blocked address, for scope `address`. */
  address: string | null;
  blockedUntil: Date;
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** An application's latest `ldap.bind` audit events, newest first. */
export async function listRecentLdapBinds(
  tx: TenantClient,
  applicationId: string,
  limit: number = LDAP_RECENT_BINDS,
): Promise<LdapRecentBind[]> {
  const events = await tx.auditEvent.findMany({
    where: { action: 'ldap.bind', targetId: applicationId },
    orderBy: { sequence: 'desc' },
    take: limit,
    select: { id: true, occurredAt: true, outcome: true, sourceIp: true, payload: true },
  });
  return events.map((event) => {
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const kind = payload.accountKind;
    const credential = payload.credential;
    return {
      id: event.id,
      occurredAt: event.occurredAt,
      login: text(payload.login),
      accountKind: kind === 'person' || kind === 'service' ? kind : null,
      sourceIp: event.sourceIp,
      outcome: event.outcome === 'success' ? 'success' : 'failure',
      reason: text(payload.reason),
      credential: credential === 'app_password' || credential === 'primary_password' ? credential : null,
    };
  });
}

/**
 * The bind throttle's blocks in force for an application: its blocked logins,
 * and the blocked addresses, which are refused on every LDAP application of
 * the tenant.
 *
 * `LdapBindThrottle` holds hashed keys and no application. The login or
 * address comes from the `ldap.bind_throttled` audit event of the trip, whose
 * key is recomputed and matched to a row still in its block. A block lasts at
 * most `LDAP_THROTTLE.maxBlockMs`, so older events are not read.
 */
export async function listLdapBindBlocks(tx: TenantClient, applicationId: string, now: Date): Promise<LdapBindBlock[]> {
  const trips = await tx.auditEvent.findMany({
    where: {
      action: 'ldap.bind_throttled',
      occurredAt: { gte: new Date(now.getTime() - LDAP_THROTTLE.maxBlockMs) },
    },
    orderBy: { sequence: 'desc' },
    take: 500,
    select: { targetId: true, sourceIp: true, payload: true },
  });

  const subjects = new Map<string, Omit<LdapBindBlock, 'blockedUntil'>>();
  for (const trip of trips) {
    const payload = (trip.payload ?? {}) as Record<string, unknown>;
    if (payload.scope === 'login') {
      const login = text(payload.login);
      if (trip.targetId !== applicationId || login === null) continue;
      const key = ldapThrottleKeys({ login, applicationId, sourceIp: null }).login;
      if (!subjects.has(key)) subjects.set(key, { scope: 'login', login, address: null });
    } else if (payload.scope === 'address') {
      const key = ldapThrottleKeys({ login: '', applicationId, sourceIp: trip.sourceIp }).address;
      if (!subjects.has(key)) subjects.set(key, { scope: 'address', login: null, address: trip.sourceIp ?? 'unknown' });
    }
  }
  if (subjects.size === 0) return [];

  const rows = await tx.ldapBindThrottle.findMany({
    where: { key: { in: [...subjects.keys()] }, blockedUntil: { gt: now } },
    select: { key: true, blockedUntil: true },
  });
  return rows
    .flatMap((row) => {
      const subject = subjects.get(row.key);
      return subject && row.blockedUntil ? [{ ...subject, blockedUntil: row.blockedUntil }] : [];
    })
    .sort((a, b) => b.blockedUntil.getTime() - a.blockedUntil.getTime());
}
