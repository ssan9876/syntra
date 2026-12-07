import { oplog } from '@syntra/connectors';
import { withTenant } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { checkBreachedPassword } from './breached-passwords.js';

export type PasswordCheck =
  | { ok: true }
  | { ok: false; reason: 'too_short' | 'too_long' | 'too_obvious' };

export interface PasswordPolicyOptions {
  minLength: number;
  login: string;
  email: string;
}

/**
 * The tenant password policy, such as it is: a length floor, a length ceiling
 * and three refusals that catch the passwords people actually pick when told to
 * pick one.
 *
 * The ceiling is not arbitrary. Argon2id's cost is proportional to input, and
 * an unbounded password field is a way to spend a server's memory on demand.
 */
export function validateNewPassword(
  password: string,
  opts: PasswordPolicyOptions,
): PasswordCheck {
  // Code points, not UTF-16 units: a password of twelve emoji is twelve
  // characters to the person who typed it.
  const length = [...password].length;
  if (length < opts.minLength) return { ok: false, reason: 'too_short' };
  if (password.length > 1024) return { ok: false, reason: 'too_long' };

  const lowered = password.toLowerCase();
  const localPart = opts.email.split('@')[0] ?? '';
  if (lowered === opts.login.toLowerCase()) return { ok: false, reason: 'too_obvious' };
  if (localPart && lowered === localPart.toLowerCase()) {
    return { ok: false, reason: 'too_obvious' };
  }
  if (new Set([...password]).size === 1) return { ok: false, reason: 'too_obvious' };

  return { ok: true };
}

/** Which act is setting the password. Recorded on the audit event. */
export type PasswordSetVia = 'change' | 'admin_set' | 'renewal' | 'reset';

export type NewPasswordCheck =
  | PasswordCheck
  /** In a known breach list. */
  | { ok: false; reason: 'breached' }
  /** The list could not be read and the tenant refuses in that case. */
  | { ok: false; reason: 'breach_check_unavailable' };

export interface NewPasswordContext extends PasswordPolicyOptions {
  /** Whose password it is. */
  userId: string;
  /** Who is setting it: the user, or an administrator. */
  actorUserId: string | null;
  sourceIp: string | null;
  via: PasswordSetVia;
}

/**
 * The whole policy for a NEW password, and the one place it is evaluated:
 * `validateNewPassword`, then the tenant's breach-list check.
 *
 * Every path that sets a password a person typed calls this: self-service
 * change, administrator set, renewal at sign-in and reset completion. It is
 * never called at sign-in, so a breach list that cannot be read never stops
 * anybody signing in.
 *
 * Network or file I/O. Never called inside a transaction.
 *
 * The audit events carry the user, the act and the mode. Never the password,
 * its hash or any part of the hash.
 */
export async function checkNewPassword(
  tenantId: string,
  password: string,
  context: NewPasswordContext,
): Promise<NewPasswordCheck> {
  const local = validateNewPassword(password, context);
  if (!local.ok) return local;

  const tenant = await withTenant(tenantId, (tx) =>
    tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { breachedPasswordCheck: true, breachedPasswordUnavailable: true },
    }),
  );
  const mode = tenant.breachedPasswordCheck;
  if (mode !== 'online' && mode !== 'offline') return { ok: true };

  const result = await checkBreachedPassword(mode, password);
  if (result.status === 'clear') return { ok: true };

  const record = (action: string, payload: Record<string, unknown>) =>
    withTenant(tenantId, (tx) =>
      recordEvent(tx, {
        actorUserId: context.actorUserId,
        action,
        targetType: 'User',
        targetId: context.userId,
        outcome: 'failure',
        sourceIp: context.sourceIp,
        payload: { via: context.via, mode, ...payload },
      }),
    );

  if (result.status === 'breached') {
    await record('auth.password_refused_breached', {});
    return { ok: false, reason: 'breached' };
  }

  const refused = tenant.breachedPasswordUnavailable === 'refuse';
  oplog('warn', `breached-password check failed: ${result.cause}`, {
    tenantId,
    userId: context.userId,
    mode,
  });
  await record('auth.password_breach_check_unavailable', {
    cause: result.cause,
    passwordAccepted: !refused,
  });
  return refused ? { ok: false, reason: 'breach_check_unavailable' } : { ok: true };
}

export interface SignInBreachCheckInput {
  userId: string;
  password: string;
  sourceIp: string | null;
}

const signInChecks = new Set<Promise<void>>();

/**
 * After a successful password sign-in: when the tenant asks for it and the
 * password is in the breach list, the user must choose a new one at their
 * next sign-in (`PasswordCredential.mustChange`, the flag an administrator's
 * set-password already uses).
 *
 * Started and NOT awaited by `authenticate()`. The sign-in that triggered it
 * has already succeeded and is never delayed or refused by it; a list that
 * cannot be read is logged and nothing else happens.
 */
export function startSignInBreachCheck(tenantId: string, input: SignInBreachCheckInput): void {
  const run = signInBreachCheck(tenantId, input)
    .catch((error: unknown) => {
      // Only the error's type: a message could carry a request URL.
      oplog('warn', 'breached-password check failed: internal error', {
        tenantId,
        userId: input.userId,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    })
    .finally(() => signInChecks.delete(run));
  signInChecks.add(run);
}

/** Resolves when every started sign-in check has finished. For tests and shutdown. */
export async function signInBreachChecksSettled(): Promise<void> {
  while (signInChecks.size > 0) await Promise.all([...signInChecks]);
}

async function signInBreachCheck(tenantId: string, input: SignInBreachCheckInput): Promise<void> {
  const subject = await withTenant(tenantId, async (tx) => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { breachedPasswordCheck: true, breachedPasswordSignInCheck: true },
    });
    const mode = tenant.breachedPasswordCheck;
    if (!tenant.breachedPasswordSignInCheck || (mode !== 'online' && mode !== 'offline')) {
      return null;
    }
    const user = await tx.user.findUnique({
      where: { id: input.userId },
      select: { kind: true, passwordSource: true, sourceId: true },
    });
    // A service account never signs in to choose a password, and the flag
    // refuses its API tokens. An upstream password cannot be changed here.
    if (!user || user.kind === 'service' || user.passwordSource !== 'local') return null;
    if (user.sourceId !== null) {
      const source = await tx.directorySource.findUnique({
        where: { id: user.sourceId },
        select: { writebackEnabled: true, writebackPassword: true },
      });
      // The directory owns this password; the renewal form does not write it.
      if (source?.writebackEnabled && source.writebackPassword) return null;
    }
    const credential = await tx.passwordCredential.findUnique({
      where: { userId: input.userId },
      select: { mustChange: true, changedAt: true },
    });
    if (!credential || credential.mustChange) return null;
    return { mode, changedAt: credential.changedAt } as const;
  });
  if (!subject) return;

  const result = await checkBreachedPassword(subject.mode, input.password);
  if (result.status === 'unavailable') {
    oplog('warn', `breached-password check failed: ${result.cause}`, {
      tenantId,
      userId: input.userId,
      mode: subject.mode,
    });
    return;
  }
  if (result.status === 'clear') return;

  await withTenant(tenantId, async (tx) => {
    // Only the password that was checked: one changed meanwhile is not it.
    const flagged = await tx.passwordCredential.updateMany({
      where: { userId: input.userId, changedAt: subject.changedAt },
      data: { mustChange: true },
    });
    if (flagged.count === 0) return;
    await recordEvent(tx, {
      actorUserId: input.userId,
      action: 'auth.password_breached_at_sign_in',
      targetType: 'User',
      targetId: input.userId,
      outcome: 'success',
      sourceIp: input.sourceIp,
      payload: { mode: subject.mode, mustChange: true },
    });
  });
}
