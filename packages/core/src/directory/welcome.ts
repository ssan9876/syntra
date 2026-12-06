import { withTenant, type TenantClient } from '@syntra/db';
import { protocolBase } from '../access/protocol-base.js';
import { recordEvent } from '../audit/audit-service.js';
import { issuePasswordSetup } from '../auth/password-reset.js';
import { deliverMessage, queueMessage } from '../notify/delivery.js';
import {
  renderMessage,
  type OutboundMessage,
  type Transport,
} from '../notify/notification-service.js';

/**
 * How long the link in a welcome email works.
 *
 * Longer than the 24 hours of a link an administrator copies by hand. That one
 * is handed over by somebody who knows when the joiner will read it; this one
 * is mailed when the login is created, which is often days before a start
 * date. The same 72 hours as an account's credential pickup link, so the two
 * emails a joiner receives expire together.
 */
export const WELCOME_SETUP_LIFETIME_MS = 72 * 60 * 60 * 1000;

/**
 * Why no welcome email was sent. Each is a fact about the account or the
 * tenant, and each has one fix.
 */
export type WelcomeSkipReason =
  /** Turned off in Settings → Sign-in. Automatic sends only. */
  | 'disabled'
  | 'not_found'
  | 'inactive'
  | 'service_account'
  /** The password is held by an upstream identity provider. */
  | 'not_local'
  /** The account already has a Syntra password. */
  | 'has_password'
  | 'no_person'
  | 'no_personal_email';

export type WelcomeTrigger =
  /** The login was just created: honours the tenant setting. */
  | 'created'
  /** An administrator pressed Send welcome email: ignores the setting. */
  | 'manual';

export interface WelcomeInput {
  userId: string;
  /** Null when Syntra sends it unprompted. */
  actorUserId: string | null;
  sourceIp: string | null;
  trigger: WelcomeTrigger;
  now?: Date | undefined;
}

export type WelcomeOutcome =
  | {
      sent: true;
      expiresAt: Date;
      /**
       * Whether the mail server accepted it. Known only when the caller
       * waited for the send; a queued send reports `null`.
       */
      delivered: boolean | null;
    }
  | { sent: false; reason: WelcomeSkipReason };

export type PreparedWelcome =
  | { ok: true; message: OutboundMessage; expiresAt: Date }
  | { ok: false; reason: WelcomeSkipReason };

/**
 * The sentence an administrator reads when no welcome email went out. Follows
 * CLAUDE.md → Writing messages: the fact, then the fix.
 */
export function welcomeSkipMessage(reason: WelcomeSkipReason, login: string): string {
  switch (reason) {
    case 'disabled':
      return 'Welcome emails are off. Turn them on in Settings → Sign-in.';
    case 'not_found':
      return `Account ${login} not found.`;
    case 'inactive':
      return `${login} is inactive. Reactivate it first.`;
    case 'service_account':
      return `${login} is a service account. Welcome emails go to people only.`;
    case 'not_local':
      return `${login} signs in through an external identity provider.`;
    case 'has_password':
      return `${login} already has a password. Use Password link to replace it.`;
    case 'no_person':
      return `${login} is not linked to a person. Link it first.`;
    case 'no_personal_email':
      return `The person linked to ${login} has no personal email. Add one on the person.`;
  }
}

const formatExpiry = (at: Date) =>
  // UTC and spelled out, as the credential pickup email does: the recipient's
  // time zone is not something this process knows.
  `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

async function prepareWelcome(
  tx: TenantClient,
  tenantId: string,
  publicUrl: string,
  input: WelcomeInput,
): Promise<PreparedWelcome> {
  const tenant = await tx.tenant.findUniqueOrThrow({
    where: { id: tenantId },
    select: { name: true, primaryDomain: true, welcomeEmailEnabled: true },
  });
  if (input.trigger === 'created' && !tenant.welcomeEmailEnabled) {
    // Nothing recorded: with the setting off this is every account, and an
    // audit row per account saying so is noise.
    return { ok: false, reason: 'disabled' };
  }

  const user = await tx.user.findUnique({
    where: { id: input.userId },
    select: {
      id: true,
      login: true,
      displayName: true,
      status: true,
      kind: true,
      passwordSource: true,
      personId: true,
    },
  });

  const skip = async (reason: WelcomeSkipReason): Promise<PreparedWelcome> => {
    // Recorded for an automatic send, so "why did Jane get no email" has an
    // answer in the audit log. A manual one answers the administrator
    // directly and needs no row.
    if (input.trigger === 'created' && user) {
      await recordEvent(tx, {
        actorUserId: input.actorUserId,
        action: 'user.welcome_skipped',
        targetType: 'User',
        targetId: user.id,
        outcome: 'success',
        sourceIp: input.sourceIp,
        payload: { login: user.login, reason },
      });
    }
    return { ok: false, reason };
  };

  if (!user) return { ok: false, reason: 'not_found' };
  if (user.status !== 'active') return skip('inactive');
  if (user.kind === 'service') return skip('service_account');
  if (user.passwordSource !== 'local') return skip('not_local');
  if ((await tx.passwordCredential.count({ where: { userId: user.id } })) > 0) {
    return skip('has_password');
  }
  if (!user.personId) return skip('no_person');
  const person = await tx.person.findUnique({
    where: { id: user.personId },
    select: { personalEmail: true },
  });
  const to = person?.personalEmail?.trim();
  if (!to) return skip('no_personal_email');

  const issued = await issuePasswordSetup(tx, {
    userId: user.id,
    actorUserId: input.actorUserId,
    sourceIp: input.sourceIp,
    now: input.now,
    lifetimeMs: WELCOME_SETUP_LIFETIME_MS,
  });
  // Both checked above, in this transaction.
  if (!issued.ok) return { ok: false, reason: issued.reason === 'not_local' ? 'not_local' : 'not_found' };

  await recordEvent(tx, {
    actorUserId: input.actorUserId,
    action: 'user.welcome_sent',
    targetType: 'User',
    targetId: user.id,
    outcome: 'success',
    sourceIp: input.sourceIp,
    // Never the address and never the link: the first is a private address,
    // the second a bearer credential.
    payload: {
      login: user.login,
      trigger: input.trigger,
      expiresAt: issued.expiresAt.toISOString(),
    },
  });

  // The tenant's own address, not PUBLIC_URL's host: the reset page and the
  // sign-in page find the tenant by hostname.
  const base = protocolBase(tenant, publicUrl);
  return {
    ok: true,
    expiresAt: issued.expiresAt,
    message: renderMessage(tenant.name, 'welcome', to, {
      displayName: user.displayName,
      login: user.login,
      setupUrl: `${base}/reset-password?token=${issued.token}`,
      expiresAt: formatExpiry(issued.expiresAt),
      signInUrl: `${base}/login`,
    }),
  };
}

/**
 * Inside a transaction the caller already holds, mints the link and writes the
 * audit rows. Returns the message for the caller to send AFTER its commit.
 *
 * For a caller that creates the login and wants the welcome to stand or fall
 * with it. `sendWelcomeEmail` is the one-call form for everything else.
 */
export async function prepareWelcomeEmail(
  tx: TenantClient,
  tenantId: string,
  publicUrl: string,
  input: WelcomeInput,
): Promise<PreparedWelcome> {
  return prepareWelcome(tx, tenantId, publicUrl, input);
}

/**
 * Sends a prepared welcome email with no transaction open.
 *
 * `wait: false` queues it: the create path must not answer slower because the
 * mail server is slow. `wait: true` is for the button, where the
 * administrator should hear that the mail server refused.
 */
export async function deliverWelcomeEmail(
  transport: Transport,
  prepared: PreparedWelcome,
  context: { tenantId: string; userId: string; wait: boolean },
): Promise<WelcomeOutcome> {
  if (!prepared.ok) return { sent: false, reason: prepared.reason };
  const delivery = {
    tenantId: context.tenantId,
    userId: context.userId,
    // The label, never the body: the body carries a live link.
    purpose: 'welcome',
  };
  if (!context.wait) {
    queueMessage(transport, prepared.message, delivery);
    return { sent: true, expiresAt: prepared.expiresAt, delivered: null };
  }
  const delivered = await deliverMessage(transport, prepared.message, delivery);
  return { sent: true, expiresAt: prepared.expiresAt, delivered };
}

/**
 * Sends a login its welcome email: a one-time link to choose its first
 * password, at the linked person's personal address.
 *
 * Refuses, with a reason, an account that cannot use one: inactive, a service
 * account, federated, already holding a password, or with no person or no
 * personal email to send to. An automatic send (`trigger: 'created'`) also
 * honours `Tenant.welcomeEmailEnabled`.
 *
 * Minting a link consumes any live setup or reset link the account had, as
 * `issuePasswordSetup` always does.
 */
export async function sendWelcomeEmail(
  tenantId: string,
  transport: Transport,
  publicUrl: string,
  input: WelcomeInput & { wait?: boolean },
): Promise<WelcomeOutcome> {
  const prepared = await withTenant(tenantId, (tx) =>
    prepareWelcome(tx, tenantId, publicUrl, input),
  );
  return deliverWelcomeEmail(transport, prepared, {
    tenantId,
    userId: input.userId,
    wait: input.wait ?? false,
  });
}
