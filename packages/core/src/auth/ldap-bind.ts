import { withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { caseInsensitiveEquals } from '../list.js';
import { isApplicationAssigned } from '../access/resolve.js';
import { appPasswordPublicId, findAppPasswordForBind, touchAppPassword } from '../access/ldap/app-password-service.js';
import {
  clearLdapBindFailures,
  ldapThrottleBlockedUntil,
  ldapThrottleKeys,
  recordLdapBindFailure,
} from '../access/ldap/ldap-throttle.js';
import { factorLockedUntil } from './factor-lockout.js';
import { isLocked, readLockout } from './login-lockout.js';
import { hashPassword, verifyPassword } from './password.js';

/**
 * The first half of an LDAP bind: who is binding, and with what.
 *
 * Called only from `authorize()`, which then evaluates the sign-in policy on
 * the result like every other sign-in. Kept apart from `authenticate()`
 * because the credential differs: an app password for this one application,
 * and the primary password only when the tenant's sign-in policy allows it
 * for this application.
 *
 * Every bind that reaches the password check costs exactly one Argon2
 * verification: the app password named by its public id, or the primary
 * password, or a fixed dummy hash when there is nothing real to check. What
 * the login holds does not change the cost.
 *
 * Failures count toward the LDAP bind throttle (`ldap-throttle.ts`), never
 * toward the account lockout, and a success does not clear the lockout. An
 * account the lockout has already locked is still refused here.
 *
 * A block refuses passwords that are not shaped like an app password, without
 * checking them. A value shaped like one is still checked: its secret is 25
 * random characters, so nothing is gained by guessing, and refusing it would
 * let five wrong binds from anybody stop an application's service account,
 * and twenty mistyped passwords from one application server stop every bind
 * that server makes.
 *
 * An expired app password is checked like a live one and then refused as
 * `app_password_expired`. The listener answers that exactly as it answers an
 * unknown password; only the audit event and the log line name the cause,
 * and only for the holder of the right value.
 */
export interface LdapBindInput {
  login: string;
  password: string;
  applicationId: string;
  /** From the bind DN: `ou=people` binds a person, `ou=services` a service account. */
  accountKind: 'person' | 'service';
  sourceIp: string | null;
}

export type LdapCredential = 'app_password' | 'primary_password';

export type LdapIdentified =
  | { ok: true; userId: string; credential: LdapCredential; appPasswordId: string | null }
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

/** Verified against when there is nothing real to check, so every path costs one verification. */
const DUMMY_HASH_PROMISE = hashPassword(`absent-ldap-credential-${Math.random()}-${Date.now()}`);

export async function identifyLdapBind(
  tenantId: string,
  input: LdapBindInput,
  now: Date,
): Promise<LdapIdentified> {
  const keys = ldapThrottleKeys(input);
  const publicId = appPasswordPublicId(input.password);

  // Phase 1: read everything the decision needs. Short, no hashing.
  const found = await withTenant(tenantId, async (tx) => {
    const throttled = (await ldapThrottleBlockedUntil(tx, keys, now)) !== null;
    if (throttled && !publicId) return { blocked: true as const };
    const user = await tx.user.findFirst({
      where: { login: caseInsensitiveEquals(input.login), kind: input.accountKind },
      select: { id: true, login: true, status: true },
    });
    const app = await tx.application.findUnique({
      where: { id: input.applicationId },
      select: { status: true, type: true },
    });
    if (!user || !app || app.status !== 'active' || app.type !== 'ldap') return { blocked: false as const, throttled, user: null };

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
    } else if (input.accountKind === 'person') {
      const policy = await tx.authPolicy.findFirst({ select: { ldapPrimaryPasswordAppIds: true } });
      if (policy?.ldapPrimaryPasswordAppIds.includes(input.applicationId)) {
        const primary = await tx.passwordCredential.findUnique({ where: { userId: user.id }, select: { hash: true } });
        if (primary) candidate = { kind: 'primary_password', hash: primary.hash, expired: false, appPassword: null };
      }
    }
    return { blocked: false as const, throttled, user, candidate, lockout: await readLockout(tx, user.id) };
  });

  if (found.blocked) {
    // No verification and no audit row per attempt: the trip was audited once.
    return { ok: false, userId: null, reason: 'throttled' };
  }

  // Phase 2: exactly one Argon2 verification, outside every transaction.
  const candidate = 'candidate' in found ? found.candidate : null;
  const verified = await verifyPassword(candidate?.hash ?? (await DUMMY_HASH_PROMISE), input.password);
  // The right value of an expired app password: refused, and the cause is
  // said only in the audit event. A wrong value stays `invalid_credentials`.
  const expired = candidate !== null && verified && candidate.expired;
  const passwordOk = candidate !== null && verified && !expired;

  // Phase 3: record the outcome.
  const fail = async (
    tx: TenantClient,
    userId: string | null,
    reason: Extract<LdapIdentified, { ok: false }>['reason'],
  ): Promise<LdapIdentified> => {
    await audit(tx, userId, input, 'failure', { reason });
    return { ok: false, userId, reason };
  };

  if (!found.user || !passwordOk || !candidate) {
    const userId = found.user?.id ?? null;
    const reason = found.user && expired ? 'app_password_expired' : 'invalid_credentials';
    // During a block the trip is already audited, and nothing is counted.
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
      });
      return fail(tx, userId, reason);
    });
  }

  const user = found.user;
  // After the password, as in `authenticate()`: a lock or a deactivation is
  // told only to somebody who already proved they hold the credential.
  if ('lockout' in found && isLocked(found.lockout, now)) return withTenant(tenantId, (tx) => fail(tx, user.id, 'account_locked'));
  if (user.status !== 'active') return withTenant(tenantId, (tx) => fail(tx, user.id, 'user_inactive'));

  // While second-factor verification is locked for this login, somebody may
  // be holding its primary password and guessing factors. The primary
  // password then does not bind; an app password, made after a second-factor
  // check, still does.
  if (candidate.kind === 'primary_password') {
    const factorLocked = await withTenant(tenantId, (tx) => factorLockedUntil(tx, user.id, now));
    if (factorLocked) return withTenant(tenantId, (tx) => fail(tx, user.id, 'factor_locked'));
  }

  return withTenant(tenantId, async (tx) => {
    // A person must be assigned to the application, by person, group or org
    // unit, exactly as for a SAML or OIDC launch. A service account reaches
    // the application its app password was issued for, by an administrator.
    if (input.accountKind === 'person' && !(await isApplicationAssigned(tx, user.id, input.applicationId))) {
      return fail(tx, user.id, 'not_assigned');
    }
    await clearLdapBindFailures(tx, keys);
    if (candidate.appPassword) await touchAppPassword(tx, candidate.appPassword, now);
    await audit(tx, user.id, input, 'success', { credential: candidate.kind });
    return { ok: true, userId: user.id, credential: candidate.kind, appPasswordId: candidate.appPassword?.id ?? null };
  });
}

async function audit(
  tx: TenantClient,
  userId: string | null,
  input: LdapBindInput,
  outcome: 'success' | 'failure',
  extra: Record<string, unknown>,
): Promise<void> {
  await recordEvent(tx, {
    actorUserId: userId,
    action: 'ldap.bind',
    targetType: 'Application',
    targetId: input.applicationId,
    outcome,
    sourceIp: input.sourceIp,
    // The login is recorded; the password never is.
    payload: { login: input.login, accountKind: input.accountKind, ...extra },
  });
}
