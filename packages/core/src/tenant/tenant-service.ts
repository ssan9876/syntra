import type { TenantClient } from '@syntra/db';
import type { BreachedPasswordCheckMode, BreachedPasswordUnavailable } from '@syntra/contracts';
import { currentTenant } from '../tenant-context.js';

/**
 * The tenant settings an administrator can change from the console.
 *
 * Deliberately not the whole row. `slug` is how a request is routed to this
 * tenant and `primaryDomain` is what a security key's relying party is derived
 * from — changing either from a web form invalidates every credential
 * registered against the old value, which is an operator's decision made
 * against a runbook, not a checkbox. `status` would let an administrator
 * disable the tenant they are signed in to.
 */
export interface TenantSettings {
  name: string;
  /**
   * A second factor on top of the password for an administrative session.
   * The floor `/api/auth/elevate` imposes.
   */
  adminMfaRequired: boolean;
  /**
   * Whether a user the policy asks for a factor from may enrol one themselves,
   * mid-sign-in, after the password has been accepted.
   */
  selfEnrolmentEnabled: boolean;
  /**
   * Whether a new person's login is mailed a one-time link to choose its first
   * password, at the person's personal address. See `sendWelcomeEmail`.
   */
  welcomeEmailEnabled: boolean;
  passwordMinLength: number;
  /**
   * Failed password attempts before an account stops accepting even the right
   * password. Zero is off, and is the default.
   *
   * This is the account's protection; the API's rate limit is the service's.
   * A rate limit keyed on the caller's address is spent by one attacker and
   * refills a minute later — it bounds how fast guesses arrive, not how many
   * an account will tolerate before one of them lands.
   */
  lockoutThreshold: number;
  /** How long failures accumulate, measured from the first of a run. */
  lockoutWindowMinutes: number;
  /** How long a lock holds. Zero means until an administrator lifts it. */
  lockoutDurationMinutes: number;
  /**
   * Days a password stays good for. Zero never expires one.
   *
   * Off by default and usually best left there: NIST SP 800-63B stopped
   * recommending scheduled rotation years ago, because a person required to
   * change a password every ninety days picks one they can iterate. It exists
   * for organizations audited against policies that still demand it.
   */
  passwordMaxAgeDays: number;
  /**
   * How many retired passwords may not be chosen again. Zero disables the
   * check. This is the half of password ageing worth switching on — it costs
   * a user nothing until they try to put an old password back into service.
   */
  passwordHistoryDepth: number;
  /**
   * Refuse a new password that is in a known breach list: `off`, `online`
   * (Have I Been Pwned range API) or `offline` (`BREACHED_PASSWORDS_FILE`).
   */
  breachedPasswordCheck: BreachedPasswordCheckMode;
  /** A new password when the list cannot be read: `allow` and record, or `refuse`. */
  breachedPasswordUnavailable: BreachedPasswordUnavailable;
  /** Also check at a successful sign-in, and require a change when breached. */
  breachedPasswordSignInCheck: boolean;
  /**
   * Whether a user may enrol a code mailed to the address on their account.
   *
   * Off by default. Wherever that same mailbox can reset the password, this
   * adds nothing an attacker holding the mailbox does not already have — so
   * it is for organizations whose mail is itself behind strong
   * authentication, and they are the ones who should switch it on.
   */
  emailOtpEnabled: boolean;
  /**
   * The hostname this tenant answers on, and the WebAuthn relying party.
   *
   * Writable, which it was not: `slug` and this were both frozen as "the two
   * fields nobody may change from here", and freezing this one meant an
   * operator deploying Syntra at their own domain had no way to say so short
   * of SQL. Requiring database access to finish an installation is not a
   * safety property.
   *
   * `slug` stays frozen, and for a better reason: it is the fallback the
   * resolver uses when the domain does not match, so it is the way back in
   * when this field is set wrong. A tenant that could change both could
   * strand itself completely.
   *
   * Null clears it, which turns WebAuthn off for the tenant — see
   * `webauthnAvailable`.
   */
  primaryDomain: string | null;
  /**
   * Other hostnames this tenant also answers on.
   *
   * One name is not enough for a real deployment: an instance is reached by IP
   * while it is being set up and by a DNS name once somebody points one at it,
   * and both have to work across the change or pointing the record is a
   * cutover with an outage in the middle.
   *
   * Security keys work only on the PRIMARY domain, whatever is in here — a
   * credential is bound to the relying party it was created against, and a
   * browser arriving by another name will not offer it.
   */
  additionalDomains: string[];
  /**
   * Session lifetimes in minutes, per scope, within `SESSION_POLICY_BOUNDS`.
   * Applied to sessions already issued as well as new ones — shortening one
   * ends every session past the new limit at its next request.
   */
  portalSessionIdleMinutes: number;
  portalSessionAbsoluteMinutes: number;
  adminSessionIdleMinutes: number;
  adminSessionAbsoluteMinutes: number;
  /**
   * The console requires a WebAuthn credential to elevate, and administrative
   * sessions a key did not establish stop working. Enforced in `authorize()`
   * and `session-service.ts`; switching it on is guarded by the route.
   */
  adminWebauthnRequired: boolean;
}

/**
 * Why a merged set of session lifetimes is refused, or null if it is not.
 *
 * The relations the request schema cannot check, because it sees one body and
 * these are about pairs — a PUT that lowers only the portal absolute lifetime
 * must be judged against the admin value already stored. The database refuses
 * the same combinations with CHECK constraints; checking here first is what
 * turns a constraint violation into a sentence an administrator can act on.
 */
export function sessionLifetimeProblem(settings: {
  portalSessionIdleMinutes: number;
  portalSessionAbsoluteMinutes: number;
  adminSessionIdleMinutes: number;
  adminSessionAbsoluteMinutes: number;
}): string | null {
  if (settings.portalSessionIdleMinutes > settings.portalSessionAbsoluteMinutes) {
    return 'The portal idle timeout cannot be longer than the portal session lifetime.';
  }
  if (settings.adminSessionIdleMinutes > settings.adminSessionAbsoluteMinutes) {
    return 'The console idle timeout cannot be longer than the console session lifetime.';
  }
  if (settings.adminSessionAbsoluteMinutes > settings.portalSessionAbsoluteMinutes) {
    return 'A console session cannot last longer than a portal session.';
  }
  return null;
}

/** What the settings screen reads, plus the one field it must not write. */
export interface TenantView extends TenantSettings {
  slug: string;
  /**
   * Whether a security key can be registered against this tenant at all.
   * Derived rather than stored: WebAuthn pins the relying party to the
   * tenant's own domain, and without one there is nothing to pin to. The
   * screen needs it to say why `adminMfaRequired` may be satisfiable by an
   * authenticator app only.
   */
  webauthnAvailable: boolean;
}

export async function readTenant(tx: TenantClient): Promise<TenantView> {
  const tenantId = await currentTenant(tx);
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  return {
    name: tenant.name,
    slug: tenant.slug,
    primaryDomain: tenant.primaryDomain,
    additionalDomains: tenant.additionalDomains,
    adminMfaRequired: tenant.adminMfaRequired,
    selfEnrolmentEnabled: tenant.selfEnrolmentEnabled,
    welcomeEmailEnabled: tenant.welcomeEmailEnabled,
    passwordMinLength: tenant.passwordMinLength,
    lockoutThreshold: tenant.lockoutThreshold,
    lockoutWindowMinutes: tenant.lockoutWindowMinutes,
    lockoutDurationMinutes: tenant.lockoutDurationMinutes,
    passwordMaxAgeDays: tenant.passwordMaxAgeDays,
    passwordHistoryDepth: tenant.passwordHistoryDepth,
    // The CHECK constraints hold the columns to these values.
    breachedPasswordCheck: tenant.breachedPasswordCheck as BreachedPasswordCheckMode,
    breachedPasswordUnavailable: tenant.breachedPasswordUnavailable as BreachedPasswordUnavailable,
    breachedPasswordSignInCheck: tenant.breachedPasswordSignInCheck,
    emailOtpEnabled: tenant.emailOtpEnabled,
    portalSessionIdleMinutes: tenant.portalSessionIdleMinutes,
    portalSessionAbsoluteMinutes: tenant.portalSessionAbsoluteMinutes,
    adminSessionIdleMinutes: tenant.adminSessionIdleMinutes,
    adminSessionAbsoluteMinutes: tenant.adminSessionAbsoluteMinutes,
    adminWebauthnRequired: tenant.adminWebauthnRequired,
    webauthnAvailable: tenant.primaryDomain !== null,
  };
}

/**
 * A parsed settings body. Spelled with an explicit `| undefined` rather than
 * as `Partial<TenantSettings>` because `exactOptionalPropertyTypes` treats
 * "present and undefined" as a different thing from "absent", and zod produces
 * the first.
 */
export type TenantSettingsPatch = {
  [K in keyof TenantSettings]?: TenantSettings[K] | undefined;
};

/**
 * Writes the settings this screen owns, leaving anything absent alone.
 *
 * A partial rather than a whole row: a form that did not mention a field must
 * not overwrite it, and the two fields nobody may change from here are absent
 * from `TenantSettings` altogether rather than filtered out at the last
 * moment.
 */
export async function updateTenant(
  tx: TenantClient,
  input: TenantSettingsPatch,
): Promise<TenantView> {
  const tenantId = await currentTenant(tx);
  await tx.tenant.update({
    where: { id: tenantId },
    data: {
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.adminMfaRequired === undefined
        ? {}
        : { adminMfaRequired: input.adminMfaRequired }),
      ...(input.selfEnrolmentEnabled === undefined
        ? {}
        : { selfEnrolmentEnabled: input.selfEnrolmentEnabled }),
      ...(input.welcomeEmailEnabled === undefined
        ? {}
        : { welcomeEmailEnabled: input.welcomeEmailEnabled }),
      ...(input.passwordMinLength === undefined
        ? {}
        : { passwordMinLength: input.passwordMinLength }),
      ...(input.lockoutThreshold === undefined
        ? {}
        : { lockoutThreshold: input.lockoutThreshold }),
      ...(input.lockoutWindowMinutes === undefined
        ? {}
        : { lockoutWindowMinutes: input.lockoutWindowMinutes }),
      ...(input.lockoutDurationMinutes === undefined
        ? {}
        : { lockoutDurationMinutes: input.lockoutDurationMinutes }),
      ...(input.passwordMaxAgeDays === undefined
        ? {}
        : { passwordMaxAgeDays: input.passwordMaxAgeDays }),
      ...(input.passwordHistoryDepth === undefined
        ? {}
        : { passwordHistoryDepth: input.passwordHistoryDepth }),
      ...(input.breachedPasswordCheck === undefined
        ? {}
        : { breachedPasswordCheck: input.breachedPasswordCheck }),
      ...(input.breachedPasswordUnavailable === undefined
        ? {}
        : { breachedPasswordUnavailable: input.breachedPasswordUnavailable }),
      ...(input.breachedPasswordSignInCheck === undefined
        ? {}
        : { breachedPasswordSignInCheck: input.breachedPasswordSignInCheck }),
      // Listed here as well as on the read. A field accepted by the request
      // schema and absent from this hand-maintained list is a PUT that answers
      // 200 and changes nothing — which is exactly what happened to the
      // lockout fields when they were first added.
      ...(input.emailOtpEnabled === undefined
        ? {}
        : { emailOtpEnabled: input.emailOtpEnabled }),
      ...(input.primaryDomain === undefined
        ? {}
        : { primaryDomain: input.primaryDomain }),
      ...(input.additionalDomains === undefined
        ? {}
        : { additionalDomains: input.additionalDomains }),
      ...(input.portalSessionIdleMinutes === undefined
        ? {}
        : { portalSessionIdleMinutes: input.portalSessionIdleMinutes }),
      ...(input.portalSessionAbsoluteMinutes === undefined
        ? {}
        : { portalSessionAbsoluteMinutes: input.portalSessionAbsoluteMinutes }),
      ...(input.adminSessionIdleMinutes === undefined
        ? {}
        : { adminSessionIdleMinutes: input.adminSessionIdleMinutes }),
      ...(input.adminSessionAbsoluteMinutes === undefined
        ? {}
        : { adminSessionAbsoluteMinutes: input.adminSessionAbsoluteMinutes }),
      ...(input.adminWebauthnRequired === undefined
        ? {}
        : { adminWebauthnRequired: input.adminWebauthnRequired }),
    },
  });
  return readTenant(tx);
}

/**
 * Raised when changing the domain would invalidate registered passkeys.
 *
 * Not a refusal to act — the same act awaiting a decision, which is why it
 * carries the count. WebAuthn binds every credential to the relying party it
 * was created against, so moving the domain does not migrate them: it makes
 * every one of them unusable, silently, at the next sign-in. The people
 * holding them find out when their key stops working.
 *
 * The same shape as `SourceOwnsObjectsError`, deliberately. That is the
 * conversation this is: here is the number, ask me again.
 */
/**
 * Raised when a hostname is already answering for a different tenant.
 *
 * The column cannot enforce this. A UNIQUE constraint on an array constrains
 * the whole array, so it would forbid two tenants sharing a LIST while happily
 * letting them share a single name — the opposite of the rule wanted. And
 * `primaryDomain`'s own UNIQUE index cannot see into anybody's additional
 * list.
 *
 * It matters because `resolveTenantId` returns the FIRST match. Two tenants
 * claiming one hostname does not produce an error at request time; it produces
 * whichever tenant the database happened to return, which is the quietest
 * possible way to serve one organization's data to another.
 */
export class DomainTakenError extends Error {
  constructor(readonly domain: string) {
    super(
      `Hostname "${domain}" is already used by another tenant.`,
    );
    this.name = 'DomainTakenError';
  }
}

/**
 * Refuses a hostname another tenant already answers on.
 *
 * Checked across BOTH columns in both directions: a name being claimed here
 * must not be another tenant's primary or additional, whichever list it is
 * being added to.
 */
export async function assertDomainsFree(
  tx: TenantClient,
  input: { primaryDomain?: string | null | undefined; additionalDomains?: string[] | undefined },
): Promise<void> {
  const tenantId = await currentTenant(tx);
  const wanted = [
    ...(input.primaryDomain ? [input.primaryDomain] : []),
    ...(input.additionalDomains ?? []),
  ];
  if (wanted.length === 0) return;

  // `findMany` over every other tenant rather than a query per name: the list
  // is short, and one round trip says which name clashed.
  const others = await tx.tenant.findMany({
    where: { NOT: { id: tenantId } },
    select: { primaryDomain: true, additionalDomains: true },
  });
  const taken = new Set(
    others.flatMap((t) => [...(t.primaryDomain ? [t.primaryDomain] : []), ...t.additionalDomains]),
  );
  for (const name of wanted) {
    if (taken.has(name)) throw new DomainTakenError(name);
  }
}

export class PasskeysWouldBreakError extends Error {
  constructor(readonly count: number) {
    super(
      `Changing the primary domain will invalidate ${count} registered security ` +
        `${count === 1 ? 'key' : 'keys'}. Their owners will have to enrol again.`,
    );
    this.name = 'PasskeysWouldBreakError';
  }
}

/**
 * How many passkeys a domain change would break, or zero.
 *
 * Read BEFORE the update and compared against what the caller acknowledged, so
 * a key registered between the warning and the confirmation is not silently
 * included in a decision nobody made about it.
 */
export async function passkeysAtRisk(
  tx: TenantClient,
  nextDomain: string | null | undefined,
): Promise<number> {
  if (nextDomain === undefined) return 0;
  const tenantId = await currentTenant(tx);
  const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  // Unchanged is not a change. Setting the same value again breaks nothing.
  if (tenant.primaryDomain === nextDomain) return 0;
  return tx.webAuthnCredential.count();
}
