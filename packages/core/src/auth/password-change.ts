import { ldapWriteback } from '@syntra/connectors';
import { withTenant } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { sourceWithPassword } from '../sync/source-service.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import { checkNewPassword } from './password-policy.js';
import { passwordWasUsedBefore } from './password-ageing.js';
import { hashPassword, setPasswordHash, verifyPassword } from './password.js';
import { endSessions } from './end-sessions.js';
import {
  pushPasswordToTargets,
  recordPasswordSyncDesync,
  type PasswordSyncResult,
} from './password-sync.js';

export interface ChangeOwnPasswordInput {
  userId: string;
  /** Re-entered, never taken from the session. */
  currentPassword: string;
  newPassword: string;
  /** The session making the request. It survives; every other one does not. */
  sessionId: string;
  sourceIp: string | null;
  now?: Date | undefined;
}

/**
 * `upstream` carries the hint so the caller can say WHERE, rather than leaving
 * somebody to guess which of their systems owns the password.
 */
export type ChangeOwnPasswordOutcome =
  /** `targets`: one entry per target with `syncPassword` on that holds an account for them. */
  | { ok: true; otherSessionsRevoked: number; targets: PasswordSyncResult[] }
  | { ok: false; reason: 'upstream'; hint: string | null }
  | { ok: false; reason: 'no_password' }
  | { ok: false; reason: 'wrong_password' }
  | { ok: false; reason: 'weak_password'; detail: string }
  | { ok: false; reason: 'unchanged' }
  /**
   * One of the last `depth` passwords this user retired. The number is carried
   * so the screen can say "any of your last five" rather than "a previous
   * one", which is the difference between a rule somebody can comply with and
   * one they have to guess at.
   */
  | { ok: false; reason: 'reused'; depth: number }
  /** The DIRECTORY refused the new password: its complexity, history or age. */
  | { ok: false; reason: 'directory_policy' }
  /** The directory could not be reached, or refused the change outright. */
  | { ok: false; reason: 'directory_unavailable' }
  /** The first target written refused the new password. Nothing changed. */
  | { ok: false; reason: 'target_policy'; message: string };

/**
 * Self-service password change, for somebody already signed in.
 *
 * Deliberately NOT the reset flow with a shortcut. A reset starts from an
 * unauthenticated stranger holding a mailbox link, so it spends a token,
 * demands a second factor and revokes everything. A change starts from a
 * person who is already authenticated and re-types the password they hold,
 * which is a different and stronger claim, and it should not cost them a trip
 * through their inbox.
 *
 * What the two share is the ending: the new hash, the revocation of everything
 * derived from the old password, and the audit record all commit together. A
 * password change whose old sessions outlive it is not a password change.
 *
 * No second factor is demanded here. The request already carries two
 * independent things — a live session and the current password — and an
 * attacker holding a stolen session still cannot pass the second. Requiring a
 * factor as well would mean a user who has enrolled one can never change their
 * password from a device that cannot present it, in exchange for a margin the
 * current-password check already covers.
 */
export async function changeOwnPassword(
  tenantId: string,
  provider: MasterKeyProvider,
  input: ChangeOwnPasswordInput,
): Promise<ChangeOwnPasswordOutcome> {
  const now = input.now ?? new Date();

  const context = await withTenant(tenantId, async (tx) => {
    const user = await tx.user.findUnique({ where: { id: input.userId } });
    if (!user) return null;
    const credential = await tx.passwordCredential.findUnique({
      where: { userId: input.userId },
    });
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const source =
      user.sourceId === null
        ? null
        : await tx.directorySource.findUnique({
            where: { id: user.sourceId },
            select: { id: true, writebackEnabled: true, writebackPassword: true },
          });
    return {
      user,
      credential,
      minLength: tenant.passwordMinLength,
      historyDepth: tenant.passwordHistoryDepth,
      // The source owns this password only if somebody deliberately said so.
      // Off, the change stays local and behaves exactly as it did before.
      writesPassword: Boolean(source?.writebackEnabled && source.writebackPassword),
      sourceId: source?.id ?? null,
    };
  });

  // No user under this tenant for a session that resolved: the session is
  // being torn down elsewhere. Nothing useful to say, and nothing to change.
  if (!context) return { ok: false, reason: 'wrong_password' };

  // The schema is explicit that an upstream account's password lives with the
  // provider and self-service must send the user there. Writing a local hash
  // for one would produce a second, divergent password that authenticates
  // nowhere the user expects -- worse than refusing.
  if (context.user.passwordSource !== 'local') {
    return {
      ok: false,
      reason: 'upstream',
      hint: context.user.passwordSourceHint,
    };
  }

  // A passkey-only account has nothing to change. Letting them SET one from
  // here would be an enrolment, not a change, and enrolment has to answer a
  // different question: whoever holds the session would gain a password
  // without proving they knew one.
  if (!context.credential) return { ok: false, reason: 'no_password' };

  const auditFailure = (reason: string) =>
    withTenant(tenantId, (tx) =>
      recordEvent(tx, {
        actorUserId: context.user.id,
        action: 'auth.password_change_failed',
        targetType: 'User',
        targetId: context.user.id,
        outcome: 'failure',
        sourceIp: input.sourceIp,
        payload: { reason },
      }),
    );

  const commit = async (): Promise<number> => {
    // Argon2id is deliberately expensive; it has no business inside Prisma's
    // 5000 ms interactive-transaction budget.
    const hash = await hashPassword(input.newPassword);
    return withTenant(tenantId, async (tx) => {
      await setPasswordHash(tx, context.user.id, hash);
      // Refresh tokens and back-channel logouts go with the sessions, because
      // `endSessions` is the only way to end sessions at all. One refresh
      // token outliving a change would hand back exactly the access the change
      // existed to end.
      const { sessionsRevoked: revoked } = await endSessions(tx, context.user.id, {
        trigger: 'password_change',
        actorUserId: context.user.id,
        exceptSessionId: input.sessionId,
      });
      await recordEvent(tx, {
        actorUserId: context.user.id,
        action: 'auth.password_changed',
        targetType: 'User',
        targetId: context.user.id,
        outcome: 'success',
        sourceIp: input.sourceIp,
        // The plaintext appears nowhere, and neither does the hash.
        payload: {
          at: now.toISOString(),
          otherSessionsRevoked: revoked,
          viaDirectory: context.writesPassword,
        },
      });
      return revoked;
    });
  };

  /**
   * The account's password lives in the directory, so the directory decides.
   *
   * The local hash is NOT checked on this path, and that is the point. Syntra's
   * hash and the domain's password can already have diverged -- the lab sat in
   * exactly that state -- and verifying locally would accept a password the
   * domain rejects and reject one it accepts. The directory verifies the
   * current password by bind, applies its own complexity, history and minimum
   * age, and its answer is the answer.
   *
   * The directory is written FIRST. If it refuses, nothing has changed
   * anywhere. If it accepts and the local write then fails, the two diverge --
   * but they diverge with the DIRECTORY holding the password the user just
   * chose and expects, which is the recoverable direction and the one that
   * makes their Windows login work at eight the next morning. The other
   * ordering leaves Syntra accepting a password the domain refuses, and the
   * support call that follows has no visible cause.
   */
  if (context.writesPassword) {
    // Checked before the round trip: a local rejection is free, and it spends
    // neither a request nor an attempt against the domain's lockout counter.
    const policy = await checkNewPassword(tenantId, input.newPassword, {
      minLength: context.minLength,
      login: context.user.login,
      email: context.user.email,
      userId: context.user.id,
      actorUserId: context.user.id,
      sourceIp: input.sourceIp,
      via: 'change',
    });
    if (!policy.ok) {
      return { ok: false, reason: 'weak_password', detail: policy.reason };
    }

    const config = await withTenant(tenantId, (tx) =>
      sourceWithPassword(tx, provider, context.sourceId!),
    );
    if (config === null) {
      await auditFailure('directory_no_credential');
      return { ok: false, reason: 'directory_unavailable' };
    }

    const written = await ldapWriteback.changePassword(config, {
      anchor: context.user.sourceAnchor ?? '',
      currentPassword: input.currentPassword,
      newPassword: input.newPassword,
    });

    if (!written.ok) {
      await auditFailure(`directory_${written.failure ?? 'transient'}`);
      switch (written.failure) {
        case 'wrong_password':
          // Counts against the domain's own lockout policy, and should. A
          // portal that let somebody grind a domain password without ever
          // tripping lockout would be a hole, not a convenience.
          return { ok: false, reason: 'wrong_password' };
        case 'policy':
          return { ok: false, reason: 'directory_policy' };
        default:
          // Never a quiet fall back to a local-only change: that is precisely
          // the divergence this path exists to remove, and it would be
          // invisible to the person doing it.
          return { ok: false, reason: 'directory_unavailable' };
      }
    }

    // The directory has the new password. Syntra's hash follows so the portal
    // keeps working with the same string the workstation now wants.
    //
    // If THAT fails, the two have diverged -- with the directory holding the
    // password the user just chose, which is the recoverable direction and the
    // reason for this ordering. What was missing is any way to find the state
    // afterwards: it propagated as a plain error with no marker, and section 9
    // names `auth.password_writeback_desync` precisely so somebody can query
    // for the accounts it happened to and reconcile them.
    //
    // Recorded and RE-THROWN. Swallowing it would report a successful change
    // to a user whose Syntra password is now the old one, which is the
    // failure this event exists to make visible rather than one to hide.
    // Targets after the directory, never instead of it: the bind as the user
    // above is what verified the current password. A target paired with this
    // source is the same directory, written already.
    const synced = await pushPasswordToTargets(tenantId, provider, {
      userId: context.user.id,
      newPassword: input.newPassword,
      requireChange: false,
      actorUserId: context.user.id,
      sourceIp: input.sourceIp,
      trigger: 'change',
      alreadyApplied: true,
      excludePairedSourceId: context.sourceId,
    });
    const targets = synced.ok ? synced.results : [];

    try {
      return { ok: true, otherSessionsRevoked: await commit(), targets };
    } catch (cause) {
      await recordPasswordSyncDesync(
        tenantId,
        { userId: context.user.id, actorUserId: context.user.id, sourceIp: input.sourceIp },
        targets,
        cause,
      );
      await withTenant(tenantId, (tx) =>
        recordEvent(tx, {
          actorUserId: context.user.id,
          action: 'auth.password_writeback_desync',
          targetType: 'User',
          targetId: context.user.id,
          outcome: 'failure',
          sourceIp: input.sourceIp,
          payload: {
            // Neither password appears, and neither does the hash. What is
            // recorded is which account, which source, and which side holds
            // the value the user expects.
            sourceId: context.sourceId,
            directoryAccepted: true,
            localApplied: false,
            reason: cause instanceof Error ? cause.message : 'unknown',
          },
        }),
      );
      throw cause;
    }
  }

  const correct = await verifyPassword(
    context.credential.hash,
    input.currentPassword,
  );
  if (!correct) {
    await withTenant(tenantId, (tx) =>
      recordEvent(tx, {
        actorUserId: context.user.id,
        action: 'auth.password_change_failed',
        targetType: 'User',
        targetId: context.user.id,
        outcome: 'failure',
        sourceIp: input.sourceIp,
        payload: { reason: 'wrong_password' },
      }),
    );
    return { ok: false, reason: 'wrong_password' };
  }

  const check = await checkNewPassword(tenantId, input.newPassword, {
    minLength: context.minLength,
    login: context.user.login,
    email: context.user.email,
    userId: context.user.id,
    actorUserId: context.user.id,
    sourceIp: input.sourceIp,
    via: 'change',
  });
  if (!check.ok) return { ok: false, reason: 'weak_password', detail: check.reason };

  // Re-typing the same password reads as success and changes nothing, which
  // is the worst outcome for somebody changing it BECAUSE it was exposed.
  // Compared against the stored hash rather than the string, so it holds even
  // if the two differ in some way the hash does not.
  if (await verifyPassword(context.credential.hash, input.newPassword)) {
    return { ok: false, reason: 'unchanged' };
  }

  // Checked last of the local checks, and outside a transaction: it costs one
  // Argon2 verification per remembered password, which is why the depth is
  // capped in the schema rather than left open.
  const reused = await withTenant(tenantId, (tx) =>
    passwordWasUsedBefore(tx, context.user.id, input.newPassword, {
      passwordMaxAgeDays: 0,
      passwordHistoryDepth: context.historyDepth,
    }),
  );
  if (reused) {
    return { ok: false, reason: 'reused', depth: context.historyDepth };
  }

  const synced = await pushPasswordToTargets(tenantId, provider, {
    userId: context.user.id,
    newPassword: input.newPassword,
    requireChange: false,
    actorUserId: context.user.id,
    sourceIp: input.sourceIp,
    trigger: 'change',
  });
  if (!synced.ok) {
    await auditFailure('target_policy');
    return { ok: false, reason: 'target_policy', message: synced.rejectedBy.message };
  }

  try {
    return { ok: true, otherSessionsRevoked: await commit(), targets: synced.results };
  } catch (cause) {
    await recordPasswordSyncDesync(
      tenantId,
      { userId: context.user.id, actorUserId: context.user.id, sourceIp: input.sourceIp },
      synced.results,
      cause,
    );
    throw cause;
  }
}

/**
 * `upstream` and `directory_owned` both mean "Syntra is not the authority on
 * this password", and they are kept apart because the administrator's next
 * action differs: one sends them to an identity provider, the other to a
 * directory they may well be able to reach from the same console.
 */
export type SetPasswordAsAdminOutcome =
  /**
   * `mustChange` is what was actually recorded: true for a person's account,
   * false for a service account (see `setPasswordAsAdmin`).
   */
  | { ok: true; sessionsRevoked: number; mustChange: boolean; targets: PasswordSyncResult[] }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'upstream'; hint: string | null }
  /** A directory owns this password. Carries the source so the caller names it. */
  | { ok: false; reason: 'directory_owned'; sourceId: string }
  | { ok: false; reason: 'weak_password'; detail: string }
  | { ok: false; reason: 'reused'; depth: number }
  /** The first target written refused the new password. Nothing changed. */
  | { ok: false; reason: 'target_policy'; message: string };

export interface SetPasswordAsAdminInput {
  userId: string;
  /** Who is doing it. Never the subject, and recorded on the audit event. */
  actorUserId: string;
  newPassword: string;
  sourceIp: string | null;
  now?: Date | undefined;
}

/**
 * An administrator setting somebody else's password.
 *
 * The gap this fills: `issuePasswordSetup` mints a one-time link, which is the
 * right primitive for a joiner and the wrong one for the support call where
 * somebody is reading a password down the phone to a person who cannot reach
 * the mailbox the link would go to.
 *
 * Distinct from `changeOwnPassword` in what it can prove, and therefore in
 * what it costs. There is no current password to re-type here — the
 * administrator does not know it, and that is the entire point — so the
 * authority comes from the permission and from the audit record naming who
 * spent it. Because the request proves nothing about the account's owner,
 * EVERY session goes, where a self-service change keeps the caller's own: a
 * change is somebody already holding the account, and this is somebody else.
 *
 * The new password is flagged must-change. Two people know it the moment it is
 * spoken, so it is a handover credential and not the user's password until the
 * user has chosen one.
 *
 * EXCEPT FOR A SERVICE ACCOUNT (`User.kind = 'service'`). Nobody signs in as
 * an integration to "choose their own" password, so the flag would never be
 * cleared -- and a pending renewal refuses the account's API tokens, which is
 * how setting a password on `svc-…` used to stop the integration dead. The
 * administrator who sets a service account's password is, by definition, the
 * person who is meant to know it; the audit event records `mustChange: false`
 * and the account kind so the exemption is never silent. A person's account is
 * unchanged: always must-change.
 */
export async function setPasswordAsAdmin(
  tenantId: string,
  provider: MasterKeyProvider,
  input: SetPasswordAsAdminInput,
): Promise<SetPasswordAsAdminOutcome> {
  const now = input.now ?? new Date();

  const context = await withTenant(tenantId, async (tx) => {
    const user = await tx.user.findUnique({ where: { id: input.userId } });
    if (!user) return null;
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
    const source =
      user.sourceId === null
        ? null
        : await tx.directorySource.findUnique({
            where: { id: user.sourceId },
            select: { id: true, writebackEnabled: true, writebackPassword: true },
          });
    return {
      user,
      minLength: tenant.passwordMinLength,
      historyDepth: tenant.passwordHistoryDepth,
      writesPassword: Boolean(source?.writebackEnabled && source.writebackPassword),
      sourceId: source?.id ?? null,
    };
  });

  if (!context) return { ok: false, reason: 'not_found' };

  // The schema is explicit that an upstream account's password lives with the
  // provider. Writing a local hash for one would produce a second, divergent
  // password that authenticates nowhere the user expects.
  if (context.user.passwordSource !== 'local') {
    return { ok: false, reason: 'upstream', hint: context.user.passwordSourceHint };
  }

  // The directory owns this password, and there is no admin-set writeback to
  // reach it with: `SourceWriteback.changePassword` takes a `currentPassword`
  // that an administrator does not have. `changeOwnPassword` writes the
  // directory FIRST for the reason its own docstring gives at length — a
  // local-only write leaves Syntra accepting a password the domain refuses,
  // and the support call that follows has no visible cause. Refusing here and
  // naming the source is the honest version of that; adding an admin-set
  // writeback to the connector is its own change.
  if (context.writesPassword) {
    return { ok: false, reason: 'directory_owned', sourceId: context.sourceId! };
  }

  const policy = await checkNewPassword(tenantId, input.newPassword, {
    minLength: context.minLength,
    login: context.user.login,
    email: context.user.email,
    userId: input.userId,
    actorUserId: input.actorUserId,
    sourceIp: input.sourceIp,
    via: 'admin_set',
  });
  if (!policy.ok) {
    return { ok: false, reason: 'weak_password', detail: policy.reason };
  }

  // Checked before the hash is computed: a refusal should not cost an Argon2id
  // pass it is going to throw away.
  const reused = await withTenant(tenantId, (tx) =>
    passwordWasUsedBefore(tx, input.userId, input.newPassword, {
      passwordMaxAgeDays: 0,
      passwordHistoryDepth: context.historyDepth,
    }),
  );
  if (reused) {
    return { ok: false, reason: 'reused', depth: context.historyDepth };
  }

  // Outside the transaction. Argon2id is deliberately expensive and has no
  // business inside Prisma's 5000 ms budget.
  const hash = await hashPassword(input.newPassword);

  const mustChange = context.user.kind !== 'service';

  // Must-change travels with it: the administrator knows this password at the
  // target too.
  const synced = await pushPasswordToTargets(tenantId, provider, {
    userId: input.userId,
    newPassword: input.newPassword,
    requireChange: mustChange,
    actorUserId: input.actorUserId,
    sourceIp: input.sourceIp,
    trigger: 'admin_set',
  });
  if (!synced.ok) {
    return { ok: false, reason: 'target_policy', message: synced.rejectedBy.message };
  }

  const sessionsRevoked = await withTenant(tenantId, async (tx) => {
    await setPasswordHash(tx, input.userId, hash, { now, mustChange });
    // An administrator setting somebody's password spares nothing: this is a
    // reset in everything but name.
    const { sessionsRevoked: revoked } = await endSessions(tx, input.userId, {
      trigger: 'password_reset',
      actorUserId: input.actorUserId ?? null,
      sourceIp: input.sourceIp ?? null,
    });
    await recordEvent(tx, {
      actorUserId: input.actorUserId,
      action: 'user.setPassword',
      targetType: 'User',
      targetId: input.userId,
      outcome: 'success',
      sourceIp: input.sourceIp,
      // The plaintext appears nowhere, and neither does the hash.
      payload: {
        at: now.toISOString(),
        sessionsRevoked: revoked,
        mustChange,
        accountKind: context.user.kind,
      },
    });
    return revoked;
  }).catch(async (cause: unknown) => {
    await recordPasswordSyncDesync(
      tenantId,
      { userId: input.userId, actorUserId: input.actorUserId, sourceIp: input.sourceIp },
      synced.results,
      cause,
    );
    throw cause;
  });

  return { ok: true, sessionsRevoked, mustChange, targets: synced.results };
}
