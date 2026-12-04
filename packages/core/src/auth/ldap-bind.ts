import { withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { isApplicationAssigned } from '../access/resolve.js';
import { liveAppPasswordHashes, touchAppPassword } from '../access/ldap/app-password-service.js';
import { clearLockout, isLocked, readLockout, recordFailure } from './login-lockout.js';
import { hashPassword, verifyPassword } from './password.js';

/**
 * The first half of an LDAP bind: who is binding, and with what.
 *
 * Called only from `authorize()`, which then evaluates the sign-in policy on
 * the result like every other sign-in. Kept apart from `authenticate()`
 * because the credential differs: an app password for this one application,
 * and the primary password only when the tenant's sign-in policy allows it
 * for this application.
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
  | { ok: true; userId: string; credential: LdapCredential }
  | {
      ok: false;
      userId: string | null;
      reason: 'invalid_credentials' | 'user_inactive' | 'account_locked' | 'not_assigned';
    };

/** Same idea as login-service's: an unknown login costs one Argon2 verification. */
const DUMMY_HASH_PROMISE = hashPassword(`absent-ldap-user-${Math.random()}-${Date.now()}`);

export async function identifyLdapBind(
  tenantId: string,
  input: LdapBindInput,
  now: Date,
): Promise<LdapIdentified> {
  // Phase 1: read everything the decision needs. Short, no hashing.
  const found = await withTenant(tenantId, async (tx) => {
    const user = await tx.user.findFirst({
      where: { login: { equals: input.login, mode: 'insensitive' }, kind: input.accountKind },
      select: { id: true, login: true, status: true },
    });
    const app = await tx.application.findUnique({
      where: { id: input.applicationId },
      select: { status: true, type: true },
    });
    if (!user || !app || app.status !== 'active' || app.type !== 'ldap') return null;
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const policy = await tx.authPolicy.findFirst({ select: { ldapPrimaryPasswordAppIds: true } });
    const primaryAllowed =
      input.accountKind === 'person' && (policy?.ldapPrimaryPasswordAppIds.includes(input.applicationId) ?? false);
    const primary = primaryAllowed
      ? await tx.passwordCredential.findUnique({ where: { userId: user.id }, select: { hash: true } })
      : null;
    return {
      user,
      appPasswords: await liveAppPasswordHashes(tx, user.id, input.applicationId, now),
      primaryHash: primary?.hash ?? null,
      lockout: await readLockout(tx, user.id),
      lockoutPolicy: {
        threshold: tenant.lockoutThreshold,
        windowMinutes: tenant.lockoutWindowMinutes,
        durationMinutes: tenant.lockoutDurationMinutes,
      },
    };
  });

  // Phase 2: Argon2, outside every transaction. An unknown login verifies
  // against the dummy hash so it costs what a wrong password costs.
  let matchedAppPassword: { id: string; lastUsedAt: Date | null } | null = null;
  let credential: LdapCredential | null = null;
  if (!found || (found.appPasswords.length === 0 && !found.primaryHash)) {
    await verifyPassword(await DUMMY_HASH_PROMISE, input.password);
  } else {
    for (const candidate of found.appPasswords) {
      if (await verifyPassword(candidate.hash, input.password)) {
        matchedAppPassword = candidate;
        credential = 'app_password';
        break;
      }
    }
    if (!credential && found.primaryHash && (await verifyPassword(found.primaryHash, input.password))) {
      credential = 'primary_password';
    }
  }

  // Phase 3: record the outcome.
  const fail = async (
    tx: TenantClient,
    userId: string | null,
    reason: Extract<LdapIdentified, { ok: false }>['reason'],
  ): Promise<LdapIdentified> => {
    await audit(tx, userId, input, 'failure', { reason });
    return { ok: false, userId, reason };
  };

  if (!found) return withTenant(tenantId, (tx) => fail(tx, null, 'invalid_credentials'));

  const userId = found.user.id;
  if (!credential) {
    return withTenant(tenantId, async (tx) => {
      await recordFailure(tx, {
        tenantId,
        userId,
        login: found.user.login,
        sourceIp: input.sourceIp,
        policy: found.lockoutPolicy,
        now,
      });
      return fail(tx, userId, 'invalid_credentials');
    });
  }

  // After the password, as in `authenticate()`: a lock or a deactivation is
  // told only to somebody who already proved they hold the credential.
  if (isLocked(found.lockout, now)) return withTenant(tenantId, (tx) => fail(tx, userId, 'account_locked'));
  if (found.user.status !== 'active') return withTenant(tenantId, (tx) => fail(tx, userId, 'user_inactive'));

  return withTenant(tenantId, async (tx) => {
    // A person must be assigned to the application, by person, group or org
    // unit, exactly as for a SAML or OIDC launch. A service account reaches
    // the application its app password was issued for, by an administrator.
    if (input.accountKind === 'person' && !(await isApplicationAssigned(tx, userId, input.applicationId))) {
      return fail(tx, userId, 'not_assigned');
    }
    await clearLockout(tx, userId);
    if (matchedAppPassword) await touchAppPassword(tx, matchedAppPassword, now);
    await audit(tx, userId, input, 'success', { credential });
    return { ok: true, userId, credential: credential! };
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
