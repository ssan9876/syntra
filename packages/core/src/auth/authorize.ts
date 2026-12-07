import { withTenant, type TenantClient } from '@syntra/db';
import { recordEvent } from '../audit/audit-service.js';
import { buildAuthContext } from '../policy/context.js';
import { evaluatePolicy } from '../policy/evaluate.js';
import { loadPolicy } from '../policy/policy-service.js';
import type {
  FactorType,
  PolicyDecision,
  PolicyOutcome,
} from '../policy/types.js';
import { isAdministrator } from '../rbac/rbac-service.js';
import { breakGlassStanding } from '../privileged/break-glass.js';
import {
  claimFactorTry,
  consumeAttempt,
  findAttempt,
  issueAttempt,
  spendIfOutOfTries,
  type AttemptPurpose,
  type ResolvedAttempt,
} from './attempt-service.js';
import { resolveApiToken } from './api-token-service.js';
import { clearFactorLockout, factorLockedUntil, recordFactorFailure } from './factor-lockout.js';
import { authenticate } from './login-service.js';
import { noteAccountUse } from './last-use.js';
import { identifyLdapBind, type LdapBindInput, type LdapCredential } from './ldap-bind.js';
import { auditRadius, identifyRadiusRequest, type RadiusAuthInput, type RadiusRequestFacts } from './radius-auth.js';
import { isServiceAccount, mustRenewPassword } from './password-ageing.js';
import { readSession, type SessionScope } from './session-service.js';
import {
  enrolledFactorTypes,
  enrollableFactorTypes,
  hasRecoveryCodes,
  verifyFactor,
} from './mfa/registry.js';
import type { RelyingParty } from './mfa/relying-party.js';
import type { FactorPresentation, FactorPresentationType } from './mfa/types.js';

export type Principal =
  | { kind: 'password'; login: string; password: string }
  /**
   * An existing Syntra session re-entering — used when launching an app.
   *
   * The factor that established the session is read off the Session row here,
   * not supplied by the caller. Without it every launch of an application
   * covered by a `require_mfa` rule re-issues the same challenge the user just
   * answered, and the application becomes permanently unreachable — and with
   * it as a caller-supplied field, any caller could claim to have presented
   * one. The session's liveness is re-checked at the same time, so a session
   * revoked between the cookie check and this decision does not launch
   * anything.
   */
  | { kind: 'session'; userId: string; sessionId: string }
  /**
   * Primary authentication happened somewhere else. Access II's upstream
   * federation adapter constructs this after the upstream provider has
   * asserted the identity; `issuer` goes into the audit event so a decision
   * can be traced back to who vouched for it.
   */
  | { kind: 'external'; userId: string; issuer: string }
  /**
   * Windows sign-in: a Kerberos ticket the caller has already validated and
   * mapped to exactly one directory account (`kerberos-service.ts`). A first
   * factor like a password, so the policy still decides whether a second one
   * is needed: `satisfied` stays null. `kerberosPrincipal` (user@REALM) goes
   * into the audit event.
   */
  | { kind: 'kerberos'; userId: string; kerberosPrincipal: string };

/**
 * What a request says about itself beyond its address.
 *
 * Optional on every arm because most callers are not an HTTP request — a
 * SCIM-driven decision or a test has no user agent, and no country header
 * either. Absent means unevaluable, which is the honest reading and the one
 * the engine already handles.
 */
export interface ClientFacts {
  /** The raw `user-agent` header. Parsed in `buildAuthContext`, not here. */
  userAgent?: string | null | undefined;
  /** Whatever the deployment's configured country header carried. */
  countryHeader?: string | null | undefined;
}

export type AuthorizeRequest =
  | {
      kind: 'primary';
      principal: Principal;
      applicationId: string | null;
      sourceIp: string | null;
      client?: ClientFacts | undefined;
      relyingParty: RelyingParty;
      /**
       * What kind of session to issue if this succeeds, and what to record on
       * any attempt this has to open along the way. The caller knows; nothing
       * downstream can work it out from ambient state without getting it
       * wrong.
       */
      scope: SessionScope;
      /**
       * A minimum the caller imposes regardless of policy. Elevation to an
       * administrative session uses it. It can only strengthen the outcome —
       * a floor never turns a deny into an allow.
       */
      floor?: PolicyOutcome | undefined;
      now?: Date | undefined;
    }
  | {
      /**
       * A machine token, presented as a bearer credential.
       *
       * A request kind rather than an exemption. The OAuth client-credentials
       * grant is this product's one exemption from `authorize()`, it was
       * granted conditionally, and a review later found a client could reach
       * it holding no credential at all -- which is an argument against a
       * second exemption rather than a precedent for one.
       *
       * Coming through here means a deactivated account's tokens stop at the
       * next request, IP policy applies to machines, and the refusal is
       * audited where every other refusal is.
       */
      kind: 'token';
      token: string;
      sourceIp: string | null;
      client?: ClientFacts | undefined;
      now?: Date | undefined;
    }
  | ({
      /**
       * A simple bind on the LDAP listener, for one LDAP application.
       *
       * Its own kind because its credential is its own: an app password for
       * that application, or the primary password only where the sign-in
       * policy allows it. After that it is decided like every other caller,
       * by the same `decide()`. An LDAP client cannot answer a second-factor
       * challenge, so a rule that asks for one refuses the bind.
       */
      kind: 'ldap_bind';
      client?: ClientFacts | undefined;
      now?: Date | undefined;
    } & LdapBindInput)
  | ({
      /**
       * A RADIUS Access-Request with a PAP password, for one RADIUS
       * application. The credential is checked as for an LDAP bind. When the
       * application asks for an authenticator code, a correct password
       * answers `challenge` with an attempt for TOTP only, and the code comes
       * back as `radius_code`. Anything else short of an allow is a refusal.
       */
      kind: 'radius';
      client?: ClientFacts | undefined;
      now?: Date | undefined;
    } & RadiusAuthInput)
  | {
      /**
       * The authenticator code answering a RADIUS `challenge`. The attempt
       * must be for the same application; the code is verified like any TOTP
       * presentation, counted against the attempt's tries and the factor
       * lockout, and then the sign-in policy is decided again with TOTP
       * presented. `credential` is what the first request returned.
       */
      kind: 'radius_code';
      attemptToken: string;
      code: string;
      login: string;
      applicationId: string;
      credential: LdapCredential;
      appPasswordId: string | null;
      sourceIp: string | null;
      radius: RadiusRequestFacts;
      client?: ClientFacts | undefined;
      now?: Date | undefined;
    }
  | {
      kind: 'continue';
      attemptToken: string;
      factor: FactorPresentation;
      sourceIp: string | null;
      client?: ClientFacts | undefined;
      relyingParty: RelyingParty;
      now?: Date | undefined;
    }
  | {
      /**
       * The user has just enrolled a factor under a forced-enrolment attempt.
       * The claim is not trusted: this re-reads what they actually hold before
       * treating the requirement as satisfied.
       */
      kind: 'enrolled';
      attemptToken: string;
      enrolledFactor: FactorType;
      sourceIp: string | null;
      client?: ClientFacts | undefined;
      relyingParty: RelyingParty;
      now?: Date | undefined;
    }
  | {
      /**
       * The user has just chosen a new password under a renewal attempt. The
       * claim is not trusted any more than the enrolment claim above is: this
       * re-decides from scratch, and if the password is somehow still expired
       * the decision comes back as `renew` again rather than letting anybody
       * through on the strength of having asked.
       */
      kind: 'renewed';
      attemptToken: string;
      sourceIp: string | null;
      client?: ClientFacts | undefined;
      relyingParty: RelyingParty;
      now?: Date | undefined;
    };

export type DenyReason =
  | 'invalid_credentials'
  /**
   * An LDAP bind with the right value of an app password past its expiry.
   * The listener answers it as `invalid_credentials`; the audit event and
   * the log line carry this.
   */
  | 'app_password_expired'
  | 'user_inactive'
  /**
   * A machine token was presented and policy asked for something a machine
   * cannot give.
   *
   * Distinct from `policy_denied` because the rule did not say no -- it said
   * "prove it with a second factor", and a bearer token has no way to. The
   * distinction matters to the operator reading the audit log: one means their
   * rule refused this caller, the other means their rule cannot be satisfied
   * by this KIND of caller and their integration will never work while it
   * matches.
   */
  | 'factor_impossible_for_token'
  /**
   * The password was right and the account is locked out after too many
   * failures. Distinct from `invalid_credentials` for the same reason
   * `factor_used_for_enrolment` is distinct from `factor_invalid`: the person
   * is holding the correct password and being refused, and an unexplained
   * refusal there is a support ticket.
   *
   * Only ever reached by somebody who supplied the right password —
   * `authenticate()` checks the lock after the password precisely so that
   * this reason cannot be used to discover which logins exist.
   */
  | 'account_locked'
  | 'policy_denied'
  | 'factor_not_enrolled'
  | 'factor_invalid'
  /**
   * The code was arithmetically correct but belongs to the counter step that
   * completed enrolment, and the replay watermark refuses it. Distinct from
   * `factor_invalid` because the caller must be able to say so: an unexplained
   * rejection of a code the user can see on their screen is a support ticket,
   * and an explained one is a sentence.
   */
  | 'factor_used_for_enrolment'
  /**
   * Too many wrong second factors for this user, across sign-ins. Reached only
   * with a live attempt, so only by somebody who supplied the password.
   */
  | 'factor_locked'
  /** The fifth wrong factor on one attempt: the attempt is spent. */
  | 'attempt_exhausted'
  | 'attempt_invalid'
  /** An LDAP bind by a person the application is not assigned to. */
  | 'not_assigned'
  /** An LDAP bind with a primary password that has to be renewed first. */
  | 'password_expired'
  /** An LDAP bind refused by the LDAP bind throttle, before the password. */
  | 'throttled';

export type AuthorizeResult =
  | {
      status: 'allow';
      userId: string;
      mayElevate: boolean;
      applicationId: string | null;
      /** Carried from the request, or from the attempt on a step-up. */
      scope: SessionScope;
      satisfiedFactor: FactorPresentationType | null;
      /**
       * Set only when this administrative session exists because of an
       * active break-glass activation. The session records it and is live
       * only while the activation is. Optional so every allowance that is
       * not break-glass reads exactly as it did.
       */
      breakGlassActivationId?: string | undefined;
      /**
       * An LDAP bind's app password, so the listener can re-check it on every
       * search. Null for a bind with the primary password; absent otherwise.
       */
      appPasswordId?: string | null | undefined;
    }
  | {
      /** Present a factor you already hold. */
      status: 'challenge';
      attemptToken: string;
      expiresAt: Date;
      /**
       * Includes 'recovery_code' when one would be accepted. It is a
       * `FactorPresentationType[]` rather than `FactorType[]` for exactly that
       * reason: a user whose only remaining factor is a printed code would
       * otherwise be handed an empty list, and the screen would open a
       * WebAuthn prompt for a key they do not have.
       */
      acceptableFactors: FactorPresentationType[];
      enrolledFactors: FactorType[];
      /** A RADIUS challenge only: the credential the password was, for `radius_code`. */
      radius?: { credential: LdapCredential; appPasswordId: string | null } | undefined;
    }
  | {
      /** Enrol a factor of the required kind. No session until you do. */
      status: 'enrol';
      attemptToken: string;
      expiresAt: Date;
      enrollableFactors: FactorType[];
    }
  | {
      /**
       * The password was right, every factor the policy wanted was presented,
       * and the password has aged past the tenant's limit. Choose a new one;
       * no session until you do.
       *
       * Deliberately raised HERE, at the point a session would otherwise be
       * issued, rather than straight after the password is checked. Raising it
       * earlier would let somebody holding a stolen password reach the change
       * form without satisfying the second factor the policy demands — which
       * is not a password expiry flow, it is account takeover with extra
       * steps.
       */
      status: 'renew';
      attemptToken: string;
      expiresAt: Date;
    }
  | { status: 'deny'; reason: DenyReason };

const STRENGTH: Record<PolicyOutcome, number> = {
  allow: 0,
  require_mfa: 1,
  require_factor: 2,
  deny: 3,
};

/** A floor may only strengthen. Ordering the outcomes is what makes that true. */
function applyFloor(
  decision: PolicyDecision,
  floor: PolicyOutcome | undefined,
): PolicyDecision {
  if (!floor) return decision;
  if (STRENGTH[floor] <= STRENGTH[decision.outcome]) return decision;
  return { outcome: floor, factorType: null, ruleId: null, ruleName: null };
}

/**
 * The name the phishing-resistance requirement goes by in audit events, where
 * a policy rule's name would otherwise be.
 */
export const ADMIN_WEBAUTHN_RULE_NAME = 'tenant: phishing-resistant console access';

/**
 * The tenant's "console needs a security key" setting, applied to a decision.
 *
 * Applied AFTER the floor and the policy, and it can only strengthen, like
 * the floor: a deny stays a deny. Anything short of a deny becomes "present
 * WebAuthn specifically" — not any second factor. An authenticator-app code,
 * an emailed code and a recovery code are all things a convincing fake sign-in
 * page can ask for and relay; a WebAuthn assertion is bound to the origin the
 * browser is really on, so a relay produces a signature for the wrong site.
 * That is the whole property this setting buys, and it is lost the moment a
 * weaker factor is accepted as a substitute — which is why a rule asking for
 * TOTP on the console is overridden here rather than honoured alongside.
 *
 * Only the admin scope and only people. A portal session authorises nothing
 * this protects. A machine token cannot present any factor at all, and is
 * refused a challenge further down regardless; tokens are issued from an
 * administrative session, which under this setting a key established.
 */
function applyAdminWebauthn(
  decision: PolicyDecision,
  required: boolean,
): PolicyDecision {
  if (!required || decision.outcome === 'deny') return decision;
  return {
    outcome: 'require_factor',
    factorType: 'webauthn',
    ruleId: null,
    ruleName: ADMIN_WEBAUTHN_RULE_NAME,
  };
}

/**
 * Whether a factor that has already been presented or enrolled during this
 * flow satisfies what the policy is asking for.
 *
 * A recovery code satisfies "any second factor" and never a named one: a rule
 * that asks for WebAuthn is asking for the hardware, and a printed code is not
 * it.
 */
function satisfiesRequirement(
  decision: PolicyDecision,
  satisfied: FactorPresentationType | null,
): boolean {
  if (!satisfied) return false;
  if (decision.outcome === 'require_mfa') return true;
  if (decision.outcome === 'require_factor') {
    return satisfied === decision.factorType;
  }
  return false;
}

async function audit(
  tx: TenantClient,
  input: {
    userId: string | null;
    action: string;
    outcome: 'success' | 'failure';
    sourceIp: string | null;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  await recordEvent(tx, {
    actorUserId: input.userId,
    action: input.action,
    targetType: 'User',
    targetId: input.userId,
    outcome: input.outcome,
    sourceIp: input.sourceIp,
    payload: input.payload,
  });
}

/**
 * The single authentication chokepoint.
 *
 * Every path that establishes who the caller is — local login, elevation,
 * application launch, and in Access II every protocol adapter and upstream
 * federation — comes through here. Policy evaluation, second-factor
 * requirements and the audit trail live here and nowhere else. A caller that
 * wants a session asks this function first; there is no second way to get an
 * allow, which is what stops a policy bypass hiding inside one adapter's code
 * path.
 *
 * It takes a tenantId rather than a caller's transaction, and opens one
 * transaction per phase. Factor verification is signature and hash work that
 * may reach outside the process, and Prisma's interactive transactions time
 * out at 5000 ms; running it inside the caller's transaction would make a slow
 * authenticator into an aborted transaction rather than a failed login.
 *
 * Everything request-derived that a decision depends on — the source address,
 * the relying party — is a field on the request rather than ambient state, so
 * a caller that cannot supply it fails to compile.
 */
export async function authorize(
  tenantId: string,
  request: AuthorizeRequest,
): Promise<AuthorizeResult> {
  const now = request.now ?? new Date();
  const result = await decideRequest(tenantId, request, now);
  // Last use, for dormancy findings and access reviews. Every allow passes
  // here, whichever kind of request produced it, so this is the one place a
  // sign-in, a launch, an LDAP bind and a token are all counted. After the
  // decision has committed and outside its transaction: `noteAccountUse`
  // never throws, so bookkeeping cannot refuse a sign-in.
  if (result.status === 'allow') {
    await noteAccountUse(tenantId, {
      userId: result.userId,
      applicationId: result.applicationId,
      now,
    });
  }
  return result;
}

async function decideRequest(
  tenantId: string,
  request: AuthorizeRequest,
  now: Date,
): Promise<AuthorizeResult> {
  if (request.kind === 'primary') return primary(tenantId, request, now);
  if (request.kind === 'token') return fromToken(tenantId, request, now);
  if (request.kind === 'ldap_bind') return fromLdapBind(tenantId, request, now);
  if (request.kind === 'radius') return fromRadius(tenantId, request, now);
  if (request.kind === 'radius_code') return fromRadiusCode(tenantId, request, now);
  if (request.kind === 'continue') {
    return continueAttempt(tenantId, request, now);
  }
  if (request.kind === 'renewed') {
    return completeRenewal(tenantId, request, now);
  }
  return completeEnrolment(tenantId, request, now);
}

/**
 * A machine token, resolved and then decided on like anybody else.
 *
 * Phase 1 is the token lookup; phase 2 is the same `decide()` every other
 * caller reaches. Nothing token-specific knows about deactivation, lockout or
 * policy -- that is the entire reason this is a request kind and not a
 * separate path.
 */
async function fromToken(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'token' }>,
  now: Date,
): Promise<AuthorizeResult> {
  const resolved = await withTenant(tenantId, (tx) =>
    resolveApiToken(tx, request.token, now),
  );

  if (!resolved) {
    // Unknown, revoked, expired and malformed are one answer here for the same
    // reason `resolveApiToken` gives them one answer: the caller learns the
    // credential did not work, not which of the four it was. There is no
    // userId to attribute the event to, which is itself why the audit row is
    // written without one rather than guessed at.
    await withTenant(tenantId, (tx) =>
      recordEvent(tx, {
        actorUserId: null,
        action: 'auth.token_denied',
        targetType: 'ApiToken',
        targetId: null,
        outcome: 'failure',
        sourceIp: request.sourceIp,
        payload: { reason: 'invalid_credentials' },
      }),
    );
    return { status: 'deny', reason: 'invalid_credentials' };
  }

  // THE ACCOUNT MUST STILL BE ACTIVE, and this check has to be here.
  //
  // `decide()` evaluates policy and nothing else -- the status check for every
  // other caller lives in `identify()`, which this path does not go through.
  // The first version of this function assumed the chokepoint covered it, and
  // a deactivated service account's token kept working; the test named
  // "stops the moment the account is deactivated" is what found that.
  //
  // It is checked on EVERY presentation rather than at issue, which is what
  // makes offboarding an integration take effect at the next request instead
  // of at the token's expiry.
  const active = await withTenant(tenantId, async (tx) => {
    const user = await tx.user.findUnique({ where: { id: resolved.userId } });
    if (user && user.status === 'active') return true;
    await recordEvent(tx, {
      actorUserId: resolved.userId,
      action: 'auth.token_denied',
      targetType: 'ApiToken',
      targetId: resolved.id,
      outcome: 'failure',
      sourceIp: request.sourceIp,
      payload: { reason: 'user_inactive' },
    });
    return false;
  });
  if (!active) return { status: 'deny', reason: 'user_inactive' };

  return decide(tenantId, {
    userId: resolved.userId,
    // A token is not launching an application; it is calling the API.
    applicationId: null,
    sourceIp: request.sourceIp,
    client: request.client,
    // The routes a token reaches are the administrative ones.
    scope: 'admin',
    floor: undefined,
    // No factor was presented and none can be. Stated rather than left to a
    // default, because `satisfied` is what `satisfiesRequirement` reads.
    satisfied: null,
    machine: true,
    now,
  });
}

/**
 * An LDAP bind: the credential is checked by `identifyLdapBind`, then the
 * same `decide()` as every other caller evaluates the sign-in policy for the
 * LDAP application. Anything short of an allow is a refusal: there is no
 * session to issue and no screen to send a challenge to.
 */
async function fromLdapBind(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'ldap_bind' }>,
  now: Date,
): Promise<AuthorizeResult> {
  const identified = await identifyLdapBind(tenantId, request, now);
  if (!identified.ok) return { status: 'deny', reason: identified.reason };
  const result = await decide(tenantId, {
    userId: identified.userId,
    applicationId: request.applicationId,
    sourceIp: request.sourceIp,
    client: request.client,
    scope: 'portal',
    floor: undefined,
    satisfied: null,
    machine: true,
    ldapCredential: identified.credential,
    now,
  });
  if (result.status === 'allow') return { ...result, appPasswordId: identified.appPasswordId };
  if (result.status === 'deny') return result;
  return { status: 'deny', reason: 'factor_impossible_for_token' };
}

/**
 * The relying party handed to the TOTP verifier for a RADIUS code. TOTP does
 * not read it; the attempt allows TOTP only, so no WebAuthn assertion is ever
 * verified against it.
 */
const RADIUS_NO_RELYING_PARTY: RelyingParty = { id: '', origin: '' };

/**
 * A RADIUS Access-Request: the credential is checked by
 * `identifyRadiusRequest`, then either the application's authenticator-code
 * step opens a TOTP-only attempt, or the same `decide()` as every other
 * caller evaluates the sign-in policy, as for an LDAP bind.
 */
async function fromRadius(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'radius' }>,
  now: Date,
): Promise<AuthorizeResult> {
  const identified = await identifyRadiusRequest(tenantId, request, now);
  if (!identified.ok) return { status: 'deny', reason: identified.reason };
  if (!identified.totpRequired) {
    return decideRadius(tenantId, request, identified.userId, identified.credential, identified.appPasswordId, null, now);
  }
  const userId = identified.userId;
  return withTenant(tenantId, async (tx): Promise<AuthorizeResult> => {
    const refuse = async (reason: DenyReason): Promise<AuthorizeResult> => {
      await auditRadius(tx, userId, request, 'failure', { stage: 'totp', reason });
      return { status: 'deny', reason };
    };
    const enrolled = await enrolledFactorTypes(tx, userId);
    if (!enrolled.includes('totp')) return refuse('factor_not_enrolled');
    if ((await factorLockedUntil(tx, userId, now)) !== null) return refuse('factor_locked');
    const attempt = await issueAttempt(tx, {
      userId,
      applicationId: request.applicationId,
      sourceIp: request.sourceIp,
      purpose: 'verify',
      scope: 'portal',
      requiredOutcome: 'require_factor',
      requiredFactor: 'totp',
      ruleId: null,
      now,
    });
    await audit(tx, {
      userId,
      action: 'auth.mfa_challenged',
      outcome: 'success',
      sourceIp: request.sourceIp,
      payload: {
        required: 'require_factor',
        requiredFactor: 'totp',
        ruleName: 'application: RADIUS authenticator code',
        applicationId: request.applicationId,
      },
    });
    return {
      status: 'challenge',
      attemptToken: attempt.token,
      expiresAt: attempt.expiresAt,
      acceptableFactors: ['totp'],
      enrolledFactors: enrolled,
      radius: { credential: identified.credential, appPasswordId: identified.appPasswordId },
    };
  });
}

/** The authenticator code answering a RADIUS challenge. */
async function fromRadiusCode(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'radius_code' }>,
  now: Date,
): Promise<AuthorizeResult> {
  const presented = await presentFactor(
    tenantId,
    {
      attemptToken: request.attemptToken,
      factor: { type: 'totp', code: request.code },
      sourceIp: request.sourceIp,
      relyingParty: RADIUS_NO_RELYING_PARTY,
      applicationId: request.applicationId,
    },
    now,
  );
  if (!presented.ok) {
    const reason = presented.result.status === 'deny' ? presented.result.reason : 'factor_invalid';
    await withTenant(tenantId, (tx) => auditRadius(tx, presented.userId, request, 'failure', { stage: 'totp', reason }));
    return presented.result;
  }
  await withTenant(tenantId, (tx) => auditRadius(tx, presented.attempt.userId, request, 'success', { stage: 'totp' }));
  return decideRadius(tenantId, request, presented.attempt.userId, request.credential, request.appPasswordId, 'totp', now);
}

/** The sign-in policy for a RADIUS sign-in. Anything short of an allow is a refusal. */
async function decideRadius(
  tenantId: string,
  request: { applicationId: string; sourceIp: string | null; client?: ClientFacts | undefined },
  userId: string,
  credential: LdapCredential,
  appPasswordId: string | null,
  satisfied: 'totp' | null,
  now: Date,
): Promise<AuthorizeResult> {
  const result = await decide(tenantId, {
    userId,
    applicationId: request.applicationId,
    sourceIp: request.sourceIp,
    client: request.client,
    scope: 'portal',
    floor: undefined,
    satisfied,
    machine: true,
    ldapCredential: credential,
    deniedAction: 'radius.auth_denied',
    now,
  });
  if (result.status === 'allow') return { ...result, appPasswordId };
  if (result.status === 'deny') return result;
  return { status: 'deny', reason: 'factor_impossible_for_token' };
}

async function primary(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'primary' }>,
  now: Date,
): Promise<AuthorizeResult> {
  // Phase 1 — establish the principal. authenticate() audits its own outcome.
  //
  // Deliberately not inside a transaction. It hashes with Argon2id, which is
  // expensive by design, and it opens its own transactions around that work
  // for exactly the reason given in this function's docstring.
  const identified = await identify(tenantId, request);

  if (!identified.ok) return { status: 'deny', reason: identified.reason };

  return decide(tenantId, {
    userId: identified.userId,
    applicationId: request.applicationId,
    sourceIp: request.sourceIp,
    client: request.client,
    scope: request.scope,
    floor: request.floor,
    // A session principal brings whatever factor established it. Launching an
    // application is a fresh decision, but it is not a fresh sign-in, and the
    // factor the user already presented still counts.
    satisfied: identified.satisfied,
    now,
  });
}

type Identified =
  | { ok: true; userId: string; satisfied: FactorPresentationType | null }
  | {
      ok: false;
      reason: 'invalid_credentials' | 'user_inactive' | 'account_locked';
    };

async function identify(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'primary' }>,
): Promise<Identified> {
  if (request.principal.kind === 'password') {
    const result = await authenticate(tenantId, {
      login: request.principal.login,
      password: request.principal.password,
      sourceIp: request.sourceIp,
    });
    // `authenticate` returns exactly the three refusals this type names, and
    // each of them is carried through as itself. The ternary this replaces
    // collapsed everything that was not `user_inactive` into
    // `invalid_credentials`, which would have silently swallowed the lockout.
    return result.ok
      ? { ok: true, userId: result.userId, satisfied: null }
      : { ok: false, reason: result.reason };
  }

  const principal = request.principal;

  return withTenant(tenantId, async (tx): Promise<Identified> => {
    const userId = principal.userId;
    const user = await tx.user.findUnique({ where: { id: userId } });
    if (!user) {
      await audit(tx, {
        userId: null,
        action: 'auth.login',
        outcome: 'failure',
        sourceIp: request.sourceIp,
        payload: {
          reason: 'invalid_credentials',
          principal: principal.kind,
        },
      });
      return { ok: false, reason: 'invalid_credentials' };
    }
    if (user.status !== 'active') {
      await audit(tx, {
        userId,
        action: 'auth.login',
        outcome: 'failure',
        sourceIp: request.sourceIp,
        payload: { reason: 'user_inactive', principal: principal.kind },
      });
      return { ok: false, reason: 'user_inactive' };
    }
    // A session principal brings whatever factor established it — read from
    // the row, never from the caller. Launching an application is a fresh
    // decision, but it is not a fresh sign-in, and the factor the user already
    // presented still counts.
    let satisfied: FactorPresentationType | null = null;
    if (principal.kind === 'session') {
      const session = await readSession(tx, principal.sessionId);
      if (!session || session.userId !== userId) {
        await audit(tx, {
          userId,
          action: 'auth.login',
          outcome: 'failure',
          sourceIp: request.sourceIp,
          payload: { reason: 'session_not_live', principal: 'session' },
        });
        return { ok: false, reason: 'invalid_credentials' };
      }
      satisfied = asPresentedFactor(session.satisfiedFactor);
    }

    await audit(tx, {
      userId,
      action: 'auth.login',
      outcome: 'success',
      sourceIp: request.sourceIp,
      payload:
        principal.kind === 'external'
          ? { principal: 'external', issuer: principal.issuer }
          : principal.kind === 'kerberos'
            ? { principal: 'kerberos', method: 'kerberos', kerberosPrincipal: principal.kerberosPrincipal }
            : { principal: 'session', satisfiedFactor: satisfied },
    });
    return { ok: true, userId, satisfied };
  });
}

/**
 * The column is a string, and only three values mean anything to the policy
 * layer. Anything else counts as no factor rather than as some factor: under a
 * `require_mfa` rule any non-null value would otherwise satisfy the
 * requirement, so a stray string would be a way past it.
 */
function asPresentedFactor(value: string | null): FactorPresentationType | null {
  return value === 'totp' || value === 'webauthn' || value === 'recovery_code'
    ? value
    : null;
}

interface DecideInput {
  userId: string;
  applicationId: string | null;
  sourceIp: string | null;
  client: ClientFacts | undefined;
  /** What session to issue, and what to stamp on any attempt opened here. */
  scope: SessionScope;
  floor: PolicyOutcome | undefined;
  /**
   * A factor presented or enrolled during this flow, or the one that
   * established the caller's existing session.
   */
  satisfied: FactorPresentationType | null;
  /**
   * The caller is a machine holding a bearer token.
   *
   * It changes exactly one thing: a policy outcome this caller cannot satisfy
   * becomes a DENY rather than a challenge. It is passed in rather than
   * inferred so that `decide` never opens an attempt row a machine will never
   * complete -- an orphan in a security-relevant table, expiring quietly, for
   * every refused request an integration makes.
   */
  machine?: boolean;
  /**
   * Set for an LDAP bind, with the credential it used. An app password is
   * exempt from the renewal gate, as a service account's token is: it is not
   * the password that aged. The primary password is not, and an expired one
   * refuses the bind outright, because a bind cannot be sent to the renewal
   * screen.
   */
  ldapCredential?: LdapCredential | undefined;
  /**
   * The audit action when a machine caller is refused because the policy
   * wants a factor it cannot present. Default: `ldap.bind_denied` with an
   * `ldapCredential`, else `auth.token_denied`.
   */
  deniedAction?: string | undefined;
  now: Date;
}

async function decide(
  tenantId: string,
  input: DecideInput,
): Promise<AuthorizeResult> {
  // Phase 2 — evaluate policy and, if a factor is needed, open an attempt.
  return withTenant(tenantId, async (tx): Promise<AuthorizeResult> => {
    const tenant = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
    });
    const policy = await loadPolicy(tx);
    const context = await buildAuthContext(tx, {
      userId: input.userId,
      applicationId: input.applicationId,
      sourceIp: input.sourceIp,
      userAgent: input.client?.userAgent ?? null,
      countryHeader: input.client?.countryHeader ?? null,
      now: input.now,
    });

    // Decided here, inside the chokepoint, from the tenant row read in this
    // same transaction — not by the elevation route as a floor. A floor is
    // something a caller remembers to pass; every path that can produce an
    // administrative session (elevation, a completed factor, a completed
    // enrolment or renewal) re-enters `decide()`, so this is the one place a
    // requirement cannot be forgotten by a caller that did not know about it.
    // BREAK-GLASS. A designated emergency account is inert outside an
    // activation: it is refused administrative scope outright, and so is any
    // machine token acting as it. Inside an activation, and only then, the
    // security-key requirement below is lifted for that account -- the one
    // sanctioned way past it, and the reason the activation is announced,
    // delayed, time-bound and reviewed (see `privileged/break-glass.ts`).
    // Everything else -- the password, the policy, the admin-MFA floor --
    // still applies.
    const breakGlass =
      input.scope === 'admin'
        ? await breakGlassStanding(tx, input.userId, input.now)
        : { designated: false, activationId: null };
    if (breakGlass.designated && (input.machine || breakGlass.activationId === null)) {
      await audit(tx, {
        userId: input.userId,
        action: 'auth.break_glass_refused',
        outcome: 'failure',
        sourceIp: input.sourceIp,
        payload: { reason: input.machine ? 'token_for_emergency_account' : 'no_active_activation' },
      });
      return { status: 'deny', reason: 'policy_denied' };
    }

    const adminWebauthn =
      tenant.adminWebauthnRequired &&
      input.scope === 'admin' &&
      !input.machine &&
      breakGlass.activationId === null;

    const decision = applyAdminWebauthn(
      applyFloor(
        evaluatePolicy(policy.rules, policy.fallback, context),
        input.floor,
      ),
      adminWebauthn,
    );

    if (decision.outcome === 'deny') {
      await audit(tx, {
        userId: input.userId,
        action: 'auth.policy_denied',
        outcome: 'failure',
        sourceIp: input.sourceIp,
        payload: {
          reason: 'policy_denied',
          ruleId: decision.ruleId,
          ruleName: decision.ruleName ?? 'tenant default',
          applicationId: input.applicationId,
        },
      });
      return { status: 'deny', reason: 'policy_denied' };
    }

    const allow = async (): Promise<AuthorizeResult> => {
      // The last gate before a session exists, and the only one every path
      // shares — password sign-in, a completed factor, a completed enrolment
      // and an application launch all arrive here.
      //
      // A SERVICE ACCOUNT'S TOKEN is the one caller exempt from the renewal
      // gate. The token does not use the password, and nobody signs in as an
      // integration to renew one, so a pending renewal -- an administrator's
      // must-change flag or scheduled expiry -- would refuse every request
      // until a human happened to sign in as `svc-…`. It is exempt from THIS
      // gate only: deactivation, lockout, policy and break-glass above still
      // apply, and an interactive sign-in to the same account still meets the
      // gate. A person's account keeps it for tokens as well, unchanged.
      if (input.ldapCredential) {
        if (
          input.ldapCredential === 'primary_password' &&
          (await mustRenewPassword(tx, input.userId, tenant, input.now))
        ) {
          await audit(tx, {
            userId: input.userId,
            action: 'auth.password_expired',
            outcome: 'failure',
            sourceIp: input.sourceIp,
            payload: { maxAgeDays: tenant.passwordMaxAgeDays, applicationId: input.applicationId, principal: 'ldap_bind' },
          });
          return { status: 'deny', reason: 'password_expired' };
        }
        const mayElevate = await isAdministrator(tx, input.userId);
        return {
          status: 'allow',
          userId: input.userId,
          mayElevate,
          applicationId: input.applicationId,
          scope: input.scope,
          satisfiedFactor: input.satisfied,
        };
      }

      const renewalApplies =
        !input.machine || !(await isServiceAccount(tx, input.userId));
      if (renewalApplies && (await mustRenewPassword(tx, input.userId, tenant, input.now))) {
        const attempt = await issueAttempt(tx, {
          userId: input.userId,
          applicationId: input.applicationId,
          sourceIp: input.sourceIp,
          purpose: 'renew',
          scope: input.scope,
          // Carried so the session issued at the far end is the one this
          // sign-in earned. Renewal changes the password; it does not change
          // what the policy already decided.
          requiredOutcome: 'require_mfa',
          requiredFactor: null,
          ruleId: decision.ruleId,
          now: input.now,
        });
        await audit(tx, {
          userId: input.userId,
          action: 'auth.password_expired',
          outcome: 'failure',
          sourceIp: input.sourceIp,
          payload: { maxAgeDays: tenant.passwordMaxAgeDays },
        });
        return {
          status: 'renew',
          attemptToken: attempt.token,
          expiresAt: attempt.expiresAt,
        };
      }

      const mayElevate = await isAdministrator(tx, input.userId);
      return {
        status: 'allow',
        userId: input.userId,
        mayElevate,
        applicationId: input.applicationId,
        scope: input.scope,
        satisfiedFactor: input.satisfied,
        ...(breakGlass.activationId === null ? {} : { breakGlassActivationId: breakGlass.activationId }),
      };
    };

    if (decision.outcome === 'allow') return allow();

    // A factor presented or enrolled earlier in this flow settles the
    // requirement without a second round trip. Re-evaluating rather than
    // trusting the earlier decision is what makes a rule tightened mid-flow
    // still apply; this is what stops that costing an extra challenge when it
    // did not tighten. Before the machine refusal below: a RADIUS sign-in
    // that answered its TOTP challenge is a machine caller with a factor.
    if (satisfiesRequirement(decision, input.satisfied)) return allow();

    // A MACHINE CANNOT ANSWER A CHALLENGE, so it is refused here -- before an
    // attempt row is opened that nothing will ever complete.
    //
    // Allowing instead would be worse than refusing: an operator whose
    // `require_mfa` rule matches their integration would believe a second
    // factor was being enforced on it, and it would not be. Returning a
    // `challenge` would be a shape the caller cannot act on. So the rule is
    // honoured the only way it can be, and the audit says which rule did it.
    if (input.machine) {
      await audit(tx, {
        userId: input.userId,
        action: input.deniedAction ?? (input.ldapCredential ? 'ldap.bind_denied' : 'auth.token_denied'),
        outcome: 'failure',
        sourceIp: input.sourceIp,
        payload: {
          reason: 'factor_impossible_for_token',
          outcome: decision.outcome,
          ruleId: decision.ruleId,
          ruleName: decision.ruleName ?? 'tenant default',
        },
      });
      return { status: 'deny', reason: 'factor_impossible_for_token' };
    }

    const enrolled = await enrolledFactorTypes(tx, input.userId);
    const acceptable: FactorPresentationType[] =
      decision.outcome === 'require_factor' && decision.factorType
        ? enrolled.filter((type) => type === decision.factorType)
        : [...enrolled];

    // A recovery code substitutes for "any second factor", never for a named
    // one. It goes into the list the caller is shown, not just into the
    // decision to issue a challenge — a user whose codes are all that is left
    // must be offered them rather than shown an empty screen.
    const recovery =
      decision.outcome === 'require_mfa' &&
      (await hasRecoveryCodes(tx, input.userId));
    if (recovery) acceptable.push('recovery_code');

    if (acceptable.length > 0) {
      // The attempt and the audit event that explains it commit together. An
      // attempt row with no record of why it exists is a half-open door
      // nobody can account for.
      const attempt = await issueAttempt(tx, {
        userId: input.userId,
        applicationId: input.applicationId,
        sourceIp: input.sourceIp,
        purpose: 'verify',
        scope: input.scope,
        requiredOutcome:
          decision.outcome === 'require_factor'
            ? 'require_factor'
            : 'require_mfa',
        requiredFactor: decision.factorType,
        ruleId: decision.ruleId,
        now: input.now,
      });
      await audit(tx, {
        userId: input.userId,
        action: 'auth.mfa_challenged',
        outcome: 'success',
        sourceIp: input.sourceIp,
        payload: {
          required: decision.outcome,
          requiredFactor: decision.factorType,
          ruleName: decision.ruleName ?? 'tenant default',
        },
      });
      return {
        status: 'challenge',
        attemptToken: attempt.token,
        expiresAt: attempt.expiresAt,
        acceptableFactors: acceptable,
        enrolledFactors: enrolled,
      };
    }

    // The user holds nothing that satisfies the rule. Rather than refusing —
    // which would lock out everyone the first time a tenant switches MFA on,
    // with no self-service way back — offer to enrol one now.
    //
    // SECURITY TRADE, ACCEPTED DELIBERATELY: a stolen password now buys the
    // attacker the ability to enrol their own factor, because primary
    // authentication has already succeeded by the time we get here. The
    // alternative is a product no tenant can ever turn MFA on in. The same
    // stolen password previously bought a full session with no factor at all,
    // so this is not a step backwards — but it is visible after the fact,
    // which is why the enrolment writes its own audit event naming the
    // forced-enrolment challenge it happened under.
    const offerable = enrollableFactorTypes().filter((type) => {
      // A tenant with no primary domain has no relying party, so a security
      // key cannot be registered against it — the WebAuthn endpoints refuse
      // with a 409 the user standing at the enrolment screen can do nothing
      // about. `policy-service.ts` catches this at write time for a rule that
      // names WebAuthn, where an administrator is there to read the message;
      // a plain `require_mfa` rule reaches the same dead end by another door,
      // and offering the type at all is what walks the user into it.
      if (type === 'webauthn' && !tenant.primaryDomain) return false;
      // The same dead end, one switch along, and the one the email-OTP
      // verifier's own docstring promised was handled here and was not.
      // `enrollableFactorTypes()` answers what this DEPLOYMENT can do and has
      // no tenant to consult; emailed codes are off per tenant until somebody
      // turns them on, and offering the type to a tenant that has not is an
      // enrolment screen whose only option answers 409.
      if (type === 'email_otp' && !tenant.emailOtpEnabled) return false;
      if (decision.outcome === 'require_factor' && decision.factorType) {
        return type === decision.factorType;
      }
      return true;
    });

    // NO FORCED ENROLMENT INTO THE CONSOLE UNDER THE PHISHING-RESISTANT
    // SETTING. The trade accepted above — a stolen password buys the ability
    // to enrol a factor — is exactly the attack this setting exists to stop:
    // somebody who relayed a password (and, for the portal, a code) through a
    // fake page would otherwise be offered "register a security key" and
    // register their own. So an administrator without a key is refused, and
    // registers one from the Security page of a portal session instead, where
    // the enrolment is its own audited act rather than a step inside an
    // elevation. Lockout is prevented at the other end: the setting cannot be
    // switched on by anyone not holding a key-established session.
    if (adminWebauthn) {
      await audit(tx, {
        userId: input.userId,
        action: 'auth.mfa_unavailable',
        outcome: 'failure',
        sourceIp: input.sourceIp,
        payload: {
          reason: 'factor_not_enrolled',
          required: decision.outcome,
          requiredFactor: decision.factorType,
          ruleName: decision.ruleName,
          adminWebauthnRequired: true,
        },
      });
      return { status: 'deny', reason: 'factor_not_enrolled' };
    }

    if (tenant.selfEnrolmentEnabled && offerable.length > 0) {
      const attempt = await issueAttempt(tx, {
        userId: input.userId,
        applicationId: input.applicationId,
        sourceIp: input.sourceIp,
        purpose: 'enrol',
        scope: input.scope,
        requiredOutcome:
          decision.outcome === 'require_factor'
            ? 'require_factor'
            : 'require_mfa',
        requiredFactor: decision.factorType,
        ruleId: decision.ruleId,
        now: input.now,
      });
      await audit(tx, {
        userId: input.userId,
        action: 'auth.enrolment_required',
        outcome: 'success',
        sourceIp: input.sourceIp,
        payload: {
          required: decision.outcome,
          requiredFactor: decision.factorType,
          ruleName: decision.ruleName ?? 'tenant default',
          offered: offerable,
        },
      });
      return {
        status: 'enrol',
        attemptToken: attempt.token,
        expiresAt: attempt.expiresAt,
        enrollableFactors: offerable,
      };
    }

    // Either the tenant issues factors by hand and has turned self-enrolment
    // off, or this deployment has no verifier for the required type. Both are
    // genuine dead ends, and saying so is honest.
    await audit(tx, {
      userId: input.userId,
      action: 'auth.mfa_unavailable',
      outcome: 'failure',
      sourceIp: input.sourceIp,
      payload: {
        reason: 'factor_not_enrolled',
        required: decision.outcome,
        requiredFactor: decision.factorType,
        ruleName: decision.ruleName ?? 'tenant default',
        selfEnrolmentEnabled: tenant.selfEnrolmentEnabled,
      },
    });
    return { status: 'deny', reason: 'factor_not_enrolled' };
  });
}

/** Reads a live attempt of the expected purpose, or null. */
async function liveAttempt(
  tenantId: string,
  token: string,
  purpose: AttemptPurpose,
  now: Date,
): Promise<ResolvedAttempt | null> {
  const attempt = await withTenant(tenantId, (tx) =>
    findAttempt(tx, token, now),
  );
  // An enrolment attempt cannot be spent on a verification, or a user could be
  // walked into enrolling one factor and signing in with another.
  if (!attempt || attempt.purpose !== purpose) return null;
  return attempt;
}

/** The user must still be there and still be active between the two calls. */
async function stillActive(tenantId: string, userId: string): Promise<boolean> {
  const user = await withTenant(tenantId, (tx) =>
    tx.user.findUnique({ where: { id: userId } }),
  );
  return Boolean(user && user.status === 'active');
}

type Presented =
  | { ok: true; attempt: ResolvedAttempt }
  | { ok: false; userId: string | null; result: AuthorizeResult };

/**
 * Checks a second factor against a live verification attempt and spends the
 * attempt when it verifies. The caller then decides the sign-in again. With
 * `applicationId`, the attempt must have been opened for that application.
 */
async function presentFactor(
  tenantId: string,
  request: {
    attemptToken: string;
    factor: FactorPresentation;
    sourceIp: string | null;
    relyingParty: RelyingParty;
    applicationId?: string | undefined;
  },
  now: Date,
): Promise<Presented> {
  // Phase 1 — read the attempt. Not consumed yet: a wrong code should cost the
  // user a retry, not the whole sign-in.
  const attempt = await liveAttempt(
    tenantId,
    request.attemptToken,
    'verify',
    now,
  );
  if (!attempt || (request.applicationId !== undefined && attempt.applicationId !== request.applicationId)) {
    return { ok: false, userId: null, result: { status: 'deny', reason: 'attempt_invalid' } };
  }

  // A named factor cannot be satisfied by a different one, and a recovery code
  // never satisfies a named factor.
  if (
    attempt.requiredOutcome === 'require_factor' &&
    attempt.requiredFactor !== request.factor.type
  ) {
    await withTenant(tenantId, (tx) =>
      audit(tx, {
        userId: attempt.userId,
        action: 'auth.mfa_failed',
        outcome: 'failure',
        sourceIp: request.sourceIp,
        payload: {
          reason: 'wrong_factor_type',
          required: attempt.requiredFactor,
          presented: request.factor.type,
        },
      }),
    );
    return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'factor_invalid' } };
  }

  // Checked before the factor is verified, not after. A recovery code is spent
  // by the act of verifying it, so a user deactivated mid-flow would otherwise
  // burn one of their ten codes on a sign-in that was always going to be
  // refused. The window between this check and the consume below is still
  // non-zero — a deactivation landing inside it spends the code — and that is
  // accepted: the alternative is holding a transaction open across the
  // verification, which is the constraint this whole design exists to respect.
  if (!(await stillActive(tenantId, attempt.userId))) {
    return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'user_inactive' } };
  }

  // Before the factor is verified: a locked user's factor is not checked at
  // all, and each verification spends one of the attempt's tries first, so
  // concurrent guesses cannot share one.
  const claim = await withTenant(tenantId, async (tx) => {
    const lockedUntil = await factorLockedUntil(tx, attempt.userId, now);
    if (lockedUntil !== null) {
      await audit(tx, {
        userId: attempt.userId,
        action: 'auth.mfa_failed',
        outcome: 'failure',
        sourceIp: request.sourceIp,
        payload: { reason: 'factor_locked', lockedUntil: lockedUntil.toISOString() },
      });
      return 'locked' as const;
    }
    return (await claimFactorTry(tx, attempt.id, now)) ? ('claimed' as const) : ('spent' as const);
  });
  if (claim === 'locked') return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'factor_locked' } };
  if (claim === 'spent') return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'attempt_invalid' } };

  // Phase 2 — verify. Outside any transaction: this is crypto and, for
  // WebAuthn, possibly a network read.
  const verification = await verifyFactor(
    tenantId,
    attempt.userId,
    request.factor,
    { now, relyingParty: request.relyingParty },
  );

  if (!verification.ok) {
    const after = await withTenant(tenantId, async (tx) => {
      await audit(tx, {
        userId: attempt.userId,
        action: 'auth.mfa_failed',
        outcome: 'failure',
        sourceIp: request.sourceIp,
        payload: { reason: verification.reason, factor: request.factor.type },
      });
      const lockedUntil = await recordFactorFailure(tx, {
        tenantId,
        userId: attempt.userId,
        sourceIp: request.sourceIp,
        now,
      });
      const spent = await spendIfOutOfTries(tx, attempt.id, now);
      return { lockedUntil, spent };
    });
    if (after.lockedUntil !== null) return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'factor_locked' } };
    if (after.spent) return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'attempt_exhausted' } };
    // One verifier reason is surfaced rather than collapsed: the code that
    // completed enrolment is refused by the replay watermark, and a user
    // looking at a correct-looking code on their phone needs to be told that
    // rather than left to guess. It is safe to distinguish here and nowhere
    // else, because reaching this point already required a valid attempt token
    // issued after primary authentication succeeded — it discloses nothing an
    // attacker does not already hold.
    if (verification.reason === 'totp_used_for_enrolment') {
      return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'factor_used_for_enrolment' } };
    }
    return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'factor_invalid' } };
  }

  // Phase 3 — consume the attempt and audit it together, then re-decide.
  const consumed = await withTenant(tenantId, async (tx) => {
    const ok = await consumeAttempt(tx, attempt.id, now);
    if (ok) {
      await clearFactorLockout(tx, attempt.userId);
      await audit(tx, {
        userId: attempt.userId,
        action: 'auth.mfa_verified',
        outcome: 'success',
        sourceIp: request.sourceIp,
        payload: { factor: request.factor.type },
      });
    }
    return ok;
  });
  if (!consumed) return { ok: false, userId: attempt.userId, result: { status: 'deny', reason: 'attempt_invalid' } };

  return { ok: true, attempt };
}

async function continueAttempt(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'continue' }>,
  now: Date,
): Promise<AuthorizeResult> {
  const presented = await presentFactor(tenantId, request, now);
  if (!presented.ok) return presented.result;
  const attempt = presented.attempt;

  // Re-evaluating rather than trusting the stored decision means a rule
  // tightened while the user was reaching for their phone still applies.
  return decide(tenantId, {
    userId: attempt.userId,
    applicationId: attempt.applicationId,
    sourceIp: request.sourceIp,
    client: request.client,
    // From the attempt, which recorded what its issuer intended. Never from
    // whether this request happened to arrive with a cookie.
    scope: attempt.scope,
    floor: undefined,
    satisfied: request.factor.type,
    now,
  });
}

async function completeEnrolment(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'enrolled' }>,
  now: Date,
): Promise<AuthorizeResult> {
  const attempt = await liveAttempt(
    tenantId,
    request.attemptToken,
    'enrol',
    now,
  );
  if (!attempt) return { status: 'deny', reason: 'attempt_invalid' };
  if (!(await stillActive(tenantId, attempt.userId))) {
    return { status: 'deny', reason: 'user_inactive' };
  }

  if (
    attempt.requiredOutcome === 'require_factor' &&
    attempt.requiredFactor !== request.enrolledFactor
  ) {
    return { status: 'deny', reason: 'factor_invalid' };
  }

  // The caller's claim is not evidence. Read what the user actually holds now:
  // the enrolment endpoint and this call are separate requests, and only the
  // database knows whether the enrolment committed.
  const enrolled = await withTenant(tenantId, (tx) =>
    enrolledFactorTypes(tx, attempt.userId),
  );
  if (!enrolled.includes(request.enrolledFactor)) {
    return { status: 'deny', reason: 'factor_not_enrolled' };
  }

  const consumed = await withTenant(tenantId, async (tx) => {
    const ok = await consumeAttempt(tx, attempt.id, now);
    if (ok) {
      // Named explicitly, so a factor enrolled by whoever held the password
      // during a forced-enrolment challenge is visible in the log afterwards
      // rather than looking like an ordinary self-service enrolment.
      await audit(tx, {
        userId: attempt.userId,
        action: 'auth.forced_enrolment_completed',
        outcome: 'success',
        sourceIp: request.sourceIp,
        payload: {
          factor: request.enrolledFactor,
          required: attempt.requiredOutcome,
          requiredFactor: attempt.requiredFactor,
          ruleId: attempt.ruleId,
          underForcedEnrolment: true,
        },
      });
    }
    return ok;
  });
  if (!consumed) return { status: 'deny', reason: 'attempt_invalid' };

  if (!(await stillActive(tenantId, attempt.userId))) {
    return { status: 'deny', reason: 'user_inactive' };
  }

  // Enrolling is itself proof of possession — a TOTP enrolment is confirmed by
  // a live code, and a WebAuthn registration carries an attestation the
  // authenticator signed. So the factor counts as presented for this sign-in,
  // and the user is not asked for it twice in a row.
  return decide(tenantId, {
    userId: attempt.userId,
    applicationId: attempt.applicationId,
    sourceIp: request.sourceIp,
    client: request.client,
    scope: attempt.scope,
    floor: undefined,
    satisfied: request.enrolledFactor,
    now,
  });
}

/**
 * Spends a renewal attempt and re-decides the sign-in it belongs to.
 *
 * Mirrors `completeEnrolment`: the attempt is consumed and audited together,
 * and then the whole decision is taken again rather than resumed. A policy
 * rule tightened while the user was choosing a password still applies, and the
 * expiry check inside `allow()` runs again against the credential they just
 * wrote — so a renewal that did not actually change anything comes back as
 * `renew` rather than as a session.
 */
async function completeRenewal(
  tenantId: string,
  request: Extract<AuthorizeRequest, { kind: 'renewed' }>,
  now: Date,
): Promise<AuthorizeResult> {
  const attempt = await liveAttempt(tenantId, request.attemptToken, 'renew', now);
  if (!attempt) return { status: 'deny', reason: 'attempt_invalid' };
  if (!(await stillActive(tenantId, attempt.userId))) {
    return { status: 'deny', reason: 'user_inactive' };
  }

  const consumed = await withTenant(tenantId, async (tx) => {
    const ok = await consumeAttempt(tx, attempt.id, now);
    if (ok) {
      await audit(tx, {
        userId: attempt.userId,
        action: 'auth.password_renewal_completed',
        outcome: 'success',
        sourceIp: request.sourceIp,
        payload: {},
      });
    }
    return ok;
  });
  if (!consumed) return { status: 'deny', reason: 'attempt_invalid' };

  return decide(tenantId, {
    userId: attempt.userId,
    applicationId: attempt.applicationId,
    sourceIp: request.sourceIp,
    client: request.client,
    scope: attempt.scope,
    floor: undefined,
    // The renewal carried the factor requirement past, because the attempt was
    // only issued after `allow()` was already reachable. Re-deciding with no
    // satisfied factor would re-challenge somebody who answered one a minute
    // ago, so the requirement the attempt recorded is honoured here.
    satisfied: null,
    now,
  });
}
