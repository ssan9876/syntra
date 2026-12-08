import { withTenant, type TenantClient } from '@syntra/db';
import { caseInsensitiveEquals } from '../list.js';
import { recordEvent } from '../audit/audit-service.js';
import { isApplicationAssigned } from '../access/resolve.js';
import { appPasswordPublicId, findAppPasswordForBind, touchAppPassword } from '../access/ldap/app-password-service.js';
import {
  clearLdapBindFailures,
  ldapThrottleBlockedUntil,
  ldapThrottleKeys,
  recordLdapBindFailure,
} from '../access/ldap/ldap-throttle.js';
import { factorLockedUntil } from './factor-lockout.js';
import type { LdapCredential } from './ldap-bind.js';
import { isLocked, readLockout } from './login-lockout.js';
import { hashPassword, verifyPassword } from './password.js';

/**
 * The first half of a RADIUS Access-Request: who is signing in, and with
 * what. Called only from `authorize()`, which then evaluates the sign-in
 * policy on the result.
 *
 * The same rules as an LDAP bind (`ldap-bind.ts`), through the same
 * functions: an app password for this application, or the primary password
 * only when the application allows it; exactly one Argon2 verification per
 * request; failures counted by the LDAP bind throttle (per login and
 * application, and per client address, with its doubling block), never by the
 * account lockout; a locked or deactivated login refused after the password.
 *
 * The User-Name is the login, person or service account. Audited as
 * `radius.auth`, with the client and the NAS's own identifiers.
 */
export interface RadiusAuthInput {
  login: string;
  password: string;
  applicationId: string;
  /** The client's (NAS's) source address. */
  sourceIp: string | null;
  radius: RadiusRequestFacts;
}

/** What the audit event records about where a request came from. */
export interface RadiusRequestFacts {
  clientId: string;
  clientName: string;
  nasIdentifier: string | null;
  nasIpAddress: string | null;
  callingStationId: string | null;
}

export type RadiusIdentified =
  | { ok: true; userId: string; credential: LdapCredential; appPasswordId: string | null; totpRequired: boolean }
  | {
      ok: false;
      userId: string | null;
      reason:
        | 'invalid_credentials'
        | 'app_password_expired'
        | 'user_inactive'
        | 'account_locked'
        | 'factor_locked'
        | 'not_assigned'
        | 'throttled';
    };

const DUMMY_HASH_PROMISE = hashPassword(`absent-radius-credential-${Math.random()}-${Date.now()}`);

export async function identifyRadiusRequest(tenantId: string, input: RadiusAuthInput, now: Date): Promise<RadiusIdentified> {
  const keys = ldapThrottleKeys(input);
  const publicId = appPasswordPublicId(input.password);

  // Phase 1: read everything the decision needs. Short, no hashing.
  const found = await withTenant(tenantId, async (tx) => {
    const throttled = (await ldapThrottleBlockedUntil(tx, keys, now)) !== null;
    if (throttled && !publicId) return { blocked: true as const };
    const user = await tx.user.findFirst({
      where: { login: caseInsensitiveEquals(input.login) },
      select: { id: true, login: true, status: true, kind: true },
    });
    const app = await tx.application.findUnique({
      where: { id: input.applicationId },
      select: { status: true, type: true, radiusConfig: { select: { primaryPasswordAllowed: true, totpRequired: true } } },
    });
    const config = app?.radiusConfig ?? null;
    if (!user || !app || app.status !== 'active' || app.type !== 'radius' || !config) {
      return { blocked: false as const, throttled, user: null, totpRequired: false };
    }

    let candidate: {
      kind: LdapCredential;
      hash: string;
      expired: boolean;
      appPassword: { id: string; lastUsedAt: Date | null } | null;
    } | null = null;
    if (publicId) {
      const row = await findAppPasswordForBind(tx, { publicId, userId: user.id, applicationId: input.applicationId });
      if (row) {
        candidate = {
          kind: 'app_password',
          hash: row.hash,
          expired: row.expiresAt !== null && row.expiresAt <= now,
          appPassword: { id: row.id, lastUsedAt: row.lastUsedAt },
        };
      }
    } else if (user.kind === 'person' && config.primaryPasswordAllowed) {
      const primary = await tx.passwordCredential.findUnique({ where: { userId: user.id }, select: { hash: true } });
      if (primary) candidate = { kind: 'primary_password', hash: primary.hash, expired: false, appPassword: null };
    }
    return {
      blocked: false as const,
      throttled,
      user,
      candidate,
      totpRequired: config.totpRequired,
      lockout: await readLockout(tx, user.id),
    };
  });

  if (found.blocked) return { ok: false, userId: null, reason: 'throttled' };

  // Phase 2: exactly one Argon2 verification, outside every transaction.
  const candidate = 'candidate' in found ? (found.candidate ?? null) : null;
  const verified = await verifyPassword(candidate?.hash ?? (await DUMMY_HASH_PROMISE), input.password);
  const expired = candidate !== null && verified && candidate.expired;
  const passwordOk = candidate !== null && verified && !expired;

  const fail = async (
    tx: TenantClient,
    userId: string | null,
    accountKind: string | null,
    reason: Extract<RadiusIdentified, { ok: false }>['reason'],
  ): Promise<RadiusIdentified> => {
    await auditRadius(tx, userId, input, 'failure', { accountKind, reason });
    return { ok: false, userId, reason };
  };

  if (!found.user || !passwordOk || !candidate) {
    const userId = found.user?.id ?? null;
    const reason = found.user && expired ? 'app_password_expired' : 'invalid_credentials';
    if (found.throttled) return { ok: false, userId, reason };
    return withTenant(tenantId, async (tx) => {
      await recordLdapBindFailure(tx, {
        tenantId,
        keys,
        applicationId: input.applicationId,
        login: input.login,
        userId,
        sourceIp: input.sourceIp,
        now,
        action: 'radius.auth_throttled',
      });
      return fail(tx, userId, found.user?.kind ?? null, reason);
    });
  }

  const user = found.user;
  if ('lockout' in found && isLocked(found.lockout, now)) return withTenant(tenantId, (tx) => fail(tx, user.id, user.kind, 'account_locked'));
  if (user.status !== 'active') return withTenant(tenantId, (tx) => fail(tx, user.id, user.kind, 'user_inactive'));

  // As for LDAP: while second-factor verification is locked, the primary
  // password does not sign in; an app password still does.
  if (candidate.kind === 'primary_password') {
    const factorLocked = await withTenant(tenantId, (tx) => factorLockedUntil(tx, user.id, now));
    if (factorLocked) return withTenant(tenantId, (tx) => fail(tx, user.id, user.kind, 'factor_locked'));
  }

  return withTenant(tenantId, async (tx) => {
    if (user.kind === 'person' && !(await isApplicationAssigned(tx, user.id, input.applicationId))) {
      return fail(tx, user.id, user.kind, 'not_assigned');
    }
    await clearLdapBindFailures(tx, keys);
    if (candidate.appPassword) await touchAppPassword(tx, candidate.appPassword, now);
    await auditRadius(tx, user.id, input, 'success', {
      accountKind: user.kind,
      credential: candidate.kind,
      ...(found.totpRequired ? { next: 'totp' } : {}),
    });
    return {
      ok: true,
      userId: user.id,
      credential: candidate.kind,
      appPasswordId: candidate.appPassword?.id ?? null,
      totpRequired: found.totpRequired,
    };
  });
}

/** One `radius.auth` event. The login and the NAS's identifiers; never a password or code. */
export async function auditRadius(
  tx: TenantClient,
  userId: string | null,
  input: { login: string; applicationId: string; sourceIp: string | null; radius: RadiusRequestFacts },
  outcome: 'success' | 'failure',
  extra: Record<string, unknown>,
): Promise<void> {
  await recordEvent(tx, {
    actorUserId: userId,
    action: 'radius.auth',
    targetType: 'Application',
    targetId: input.applicationId,
    outcome,
    sourceIp: input.sourceIp,
    payload: {
      login: input.login,
      clientId: input.radius.clientId,
      client: input.radius.clientName,
      nasIdentifier: input.radius.nasIdentifier,
      nasIpAddress: input.radius.nasIpAddress,
      callingStationId: input.radius.callingStationId,
      ...extra,
    },
  });
}
