/**
 * The events an endpoint can subscribe to, as a person would name them.
 *
 * There are thirty-odd templates. A settings screen offering all thirty by
 * their internal names, or a text field taking `automate-*`, would be a
 * control that needs a paragraph of explanation next to it — and a control
 * that needs explaining is the wrong control. These six are what somebody
 * integrating a ticketing system actually wants to choose between.
 *
 * A subscription stores the GROUP key, not the templates it currently covers.
 * That is the point: a template added to a group later is one every existing
 * subscriber starts receiving, rather than one nobody hears about until
 * somebody notices and edits thirty endpoints by hand.
 */
export const WEBHOOK_EVENT_GROUPS = {
  'access-requests': {
    label: 'Access requests',
    source: 'template',
    description: 'Somebody asked for access, or their request was decided.',
    templates: [
      'automate-request-submitted-for-you',
      'automate-approved',
      'automate-rejected',
      'automate-refused',
      'automate-cancelled',
      'automate-request-expired',
    ],
  },
  approvals: {
    label: 'Approvals waiting',
    source: 'template',
    description: 'A request needs somebody to decide, or has been waiting too long.',
    templates: [
      'automate-stage-opened',
      'automate-reminder',
      'automate-escalated',
      'automate-escalated-past',
      'automate-blocked-no-approver',
      'automate-delegation-started',
      'automate-delegation-ended',
    ],
  },
  fulfilment: {
    label: 'Fulfilment',
    source: 'template',
    description: 'Approved access being granted in the target system, or failing to be.',
    templates: [
      'automate-fulfilled',
      'automate-partially-fulfilled',
      'automate-fulfilment-failed',
      'automate-awaiting-fulfilment-sla',
    ],
  },
  'grant-lifecycle': {
    label: 'Access ending',
    source: 'template',
    description: 'Access that is about to expire, has expired, or was swept away.',
    templates: [
      'automate-expiry-warning',
      'automate-expiry-warning-short',
      'automate-expired',
      'automate-lapsed',
      'automate-review-flagged',
      'automate-sweep-confirmation',
    ],
  },
  'access-reviews': {
    label: 'Access reviews',
    source: 'template',
    description: 'Certification campaigns and the reviewers assigned to them.',
    templates: [
      'govern-review-assigned',
      'govern-review-reminder',
      'govern-review-escalated',
      'govern-review-reassigned',
      'govern-campaign-blocked-item',
    ],
  },
  findings: {
    label: 'Governance findings',
    source: 'template',
    description: 'Separation-of-duties breaches and expiring exceptions.',
    templates: ['govern-finding-critical', 'govern-exception-expiring'],
  },
  /**
   * The three below carry AUDIT ACTION names, not notification templates.
   *
   * `eventMatches` does not care -- it is string matching either way -- and the
   * `event` on a delivery is therefore the audit action, `auth.lockout` rather
   * than `automate-approved`. `source` says which kind a group holds, so the
   * invariant "every entry names a real template" can keep its teeth for the
   * six groups it applies to instead of being weakened to accommodate these.
   *
   * They exist because configure.md tells operators to "wire these into your
   * alerting" and, until now, offered no wire: all six groups above are
   * Automate and Govern, so not one security event could reach an endpoint.
   *
   * `auth.login` is deliberately in none of them. It fires on success as well
   * as failure, so a group holding it would deliver a webhook per sign-in --
   * a thousand on a Monday morning for a thousand-user tenant, each with its
   * own retry ladder. `auth.lockout` is the aggregated signal worth waking
   * somebody for, and a receiver that wants every attempt should read the
   * audit log, which is indexed for it.
   */
  'sign-in-security': {
    label: 'Sign-in security',
    source: 'audit',
    description:
      'Somebody is being refused, or has just taken an administrative session.',
    templates: [
      'auth.lockout',
      'auth.factor_lockout',
      'auth.lockout_cleared',
      'auth.mfa_failed',
      'auth.mfa_unavailable',
      'auth.policy_denied',
      'auth.elevate',
      'auth.password_reset_requested',
      'auth.password_reset_factor_failed',
      'auth.password_reset_completed',
      'saml.signature_refused',
      'saml.acs_refused',
      'federation.assertion_refused',
      'federation.exchange_refused',
      'federation.provision_refused',
      'federation.email_refresh_refused',
      'oidc.decision_missing',
    ],
  },
  credentials: {
    label: 'Credentials',
    source: 'audit',
    description: 'What somebody signs in with has changed.',
    templates: [
      'mfa.enrolled',
      'mfa.removed',
      'mfa.enrol_failed',
      'mfa.recovery_codes_issued',
      'auth.password_changed',
      'auth.password_renewed',
      'auth.password_synced',
      'auth.password_sync_failed',
      'auth.password_refused_breached',
      'auth.password_breach_check_unavailable',
      'auth.password_breached_at_sign_in',
      'auth.password_setup_issued',
      'auth.forced_enrolment_completed',
      'session.revoked',
      'oidc.token_revoked',
      // A machine credential is a credential. An integration watching this
      // group learns that one was minted without anybody wiring it up
      // separately -- which is the point of the group existing.
      'api_token.issued',
      'api_token.revoked',
      'auth.token_denied',
      // What Syntra itself signs in WITH (backlog #34). A connector credential
      // replaced in place, each step of a dual-secret rotation, an advance
      // warning and the expiry itself, a new pinned SFTP host key, an owner or
      // declared expiry changed, and a signing key rolled over.
      'credential.changed',
      'credential.metadata_updated',
      'credential.rotation_staged',
      'credential.rotation_verified',
      'credential.rotation_cut_over',
      'credential.rotation_completed',
      'credential.rotation_rolled_back',
      'credential.rotation_cancelled',
      'credential.expiring',
      'credential.expired',
      'person_source.host_key_accepted',
      'signing_key.rotated',
    ],
  },
  configuration: {
    label: 'Configuration changes',
    source: 'audit',
    description: 'Who may do what, or who this deployment trusts, has changed.',
    templates: [
      'policy.rule_added',
      'policy.rule_updated',
      'policy.rule_deleted',
      'policy.rules_reordered',
      'policy.default_set',
      'tenant.settings_updated',
      // Who is emailed about which of these, and when a credential warns.
      'tenant.security_notifications_updated',
      'rbac.role_created',
      'rbac.role_updated',
      'rbac.role_deleted',
      'rbac.role_assigned',
      'rbac.role_revoked',
      'access.saml_configured',
      'access.oidc_configured',
      'access.upstream_configured',
      'access.claim_mapping_changed',
      // Windows sign-in: its settings, and the service keys it trusts.
      'kerberos.settings_changed',
      'kerberos.keytab_uploaded',
      'kerberos.keytab_removed',
      // An endpoint subscribed to configuration changes is told when webhook
      // endpoints change, including its own. Somebody quietly repointing an
      // integration is exactly the change an integration should announce.
      'notify.webhook_created',
      'notify.webhook_updated',
      'notify.webhook_deleted',
      'notify.webhook_secret_rotated',
      'chat.slack_configured',
      'chat.teams_configured',
      // Where the audit log goes is a configuration change a SIEM team
      // should hear about, including from the stream itself.
      'audit.stream_created',
      'audit.stream_updated',
      'audit.stream_deleted',
      'audit.stream_replayed',
      'deployment.update_requested',
      'deployment.rollback_requested',
      'deployment.restore_resumed',
      'deployment.backup_requested',
      'deployment.backup_deleted',
      'deployment.backup_verify_requested',
      'deployment.backup_downloaded',
      'deployment.backup_uploaded',
      'deployment.backup_schedule_changed',
      'deployment.restore_requested',
      // An identity provider that starts creating accounts is a configuration
      // change somebody should be able to watch, and the first sign of a
      // misconfigured provisioning rule is a burst of these.
      'scim.user_created',
      'scim.user_updated',
      'scim.user_deactivated',
      'scim.group_created',
      'scim.group_updated',
      'scim.member_added',
      'scim.member_removed',
      // Which certified adapter release writes to a target, and any override
      // that lets a deprecated one keep writing. A canary that misbehaves is
      // rolled back here, and whoever watches configuration should see both.
      'provision.target.adapter.select',
      'provision.target.adapter.rollback',
      'provision.target.adapter.deprecation_override.grant',
      'provision.target.adapter.deprecation_override.clear',
      // One person taken out of, or handed back to, a target's business
      // rules. It overrides every rule for that person, so whoever watches
      // configuration should see it.
      'provision.target.exclusion.add',
      'provision.target.exclusion.remove',
    ],
  },
  /**
   * The external-write emergency stops, both scopes, every transition.
   *
   * A group of its own rather than more lines in `configuration`, because the
   * people who need these are not the people who review role changes: a stop
   * is an incident in progress, and whoever is on call for provisioning
   * should be able to subscribe to exactly this without the rest. `expire`
   * is here for the same reason `resume` is -- "writes are flowing again" is
   * the half of the incident somebody is waiting to hear.
   */
  'write-stops': {
    label: 'Emergency write stops',
    source: 'audit',
    description: 'Connector writes were stopped, resumed, or their stop expired.',
    templates: [
      'provision.tenant.external_writes.pause',
      'provision.tenant.external_writes.resume',
      'provision.tenant.external_writes.expire',
      'provision.target.external_writes.pause',
      'provision.target.external_writes.resume',
      'provision.target.external_writes.expire',
    ],
  },
  /**
   * Bulk copies of tenant data leaving through the export service (backlog
   * #48, #52). A group of its own because the people who watch data leaving
   * -- a DLP or SIEM integration -- are not the people who watch sign-in or
   * configuration, and should be able to subscribe to exactly this. Creation,
   * each download and revocation; generation and expiry are bookkeeping.
   */
  'data-exports': {
    label: 'Data exports',
    source: 'audit',
    description: 'A bulk export of tenant data was requested, downloaded or revoked.',
    templates: ['export.request', 'export.download', 'export.revoke'],
  },
  /**
   * Privileged administrative changes held for a second administrator, and
   * emergency (break-glass) access. One group, because both are the moment
   * somebody's administrative authority is being extended past the normal
   * path, and whoever watches for that wants both. Every transition of a
   * break-glass activation is here, the request above all: it is announced
   * the moment it is asked for, so the delay before it takes effect is time
   * a receiver can act in.
   */
  'privileged-access': {
    label: 'Privileged access',
    source: 'audit',
    description: 'A privileged change awaits or received a second administrator, or emergency access was requested, used or reviewed.',
    templates: [
      'change_request.created',
      'change_request.approved',
      'change_request.rejected',
      'change_request.withdrawn',
      'change_request.expired',
      'change_request.approve_refused',
      'change_control.policy_updated',
      'break_glass.account_designated',
      'break_glass.account_revoked',
      'break_glass.credential_rotated',
      'break_glass.delay_updated',
      'break_glass.activation_requested',
      'break_glass.activation_refused',
      'break_glass.activation_cancelled',
      'break_glass.activated',
      'break_glass.ended',
      'break_glass.expired',
      'break_glass.reviewed',
      'auth.break_glass_refused',
    ],
  },
  /**
   * Lifecycle work that failed, is blocked, overdue or escalated: the alerts
   * `lifecycle/management.ts` mails to the operation's owner.
   */
  'lifecycle-alerts': {
    label: 'Lifecycle alerts',
    source: 'template',
    description: 'Joiner, mover or leaver work failed, is blocked, overdue or escalated.',
    templates: ['lifecycle-failed', 'lifecycle-access-blocked', 'lifecycle-overdue', 'lifecycle-escalated'],
  },
  /**
   * A lifecycle step that waits for a person, for a ticket system to pick up.
   *
   * `source: 'event'`: the entry is neither a mail template nor an audit
   * action. `lifecycle/handoff-event.ts` writes the delivery directly, once
   * per step, and the receiver closes it with
   * `POST /api/admin/lifecycle-operations/:id/steps/:stepId/outcome`.
   */
  'lifecycle-steps': {
    label: 'Lifecycle steps for a person',
    source: 'event',
    description: 'A joiner, mover or leaver step waits for somebody to check the target by hand.',
    templates: ['lifecycle-step-manual'],
  },
} as const;

export type WebhookEventGroup = keyof typeof WEBHOOK_EVENT_GROUPS;

export const WEBHOOK_EVENT_GROUP_KEYS = Object.keys(
  WEBHOOK_EVENT_GROUPS,
) as WebhookEventGroup[];

export function isWebhookEventGroup(value: string): value is WebhookEventGroup {
  return value in WEBHOOK_EVENT_GROUPS;
}

/**
 * Whether an endpoint subscribed to a template.
 *
 * An entry is a GROUP KEY (what the console writes), an exact template name,
 * or a prefix ending in `*` (both of which the API accepts, for an integrator
 * who wants finer control than the six groups offer).
 *
 * An empty list means EVERY event. That has to be the meaning, because
 * "subscribed to nothing yet" and "subscribed to all of them" would otherwise
 * be the same stored value, and a freshly created endpoint would silently
 * deliver nothing while looking configured.
 *
 * A bare `automate` matches nothing: treating a prefix as an implicit wildcard
 * would subscribe an endpoint to every event Automate ever adds, which is not
 * what somebody who typed one template name meant.
 */
export function eventMatches(subscribed: readonly string[], event: string): boolean {
  if (subscribed.length === 0) return true;
  return subscribed.some((pattern) => {
    if (isWebhookEventGroup(pattern)) {
      return (WEBHOOK_EVENT_GROUPS[pattern].templates as readonly string[]).includes(event);
    }
    return pattern.endsWith('*') ? event.startsWith(pattern.slice(0, -1)) : pattern === event;
  });
}

export interface WebhookEvent {
  /** The delivery's own id, so a receiver can discard a duplicate. */
  id: string;
  event: string;
  tenantId: string;
  occurredAt: Date | string;
  requestId: string | null;
  /**
   * Who Syntra notified by mail about the same thing.
   *
   * Present because a receiver routing this into a ticket needs somebody to
   * assign it to, and a delivery that says only "a stage opened" makes that
   * an extra API call the receiver may not be able to make.
   */
  recipients: string[];
  /**
   * The template's own variables: names, dates, links.
   *
   * Never a credential. The only two templates that carry one — `welcome` and
   * `password-reset` — are sent directly by Core and are not enqueueable, so
   * they cannot reach this path at all. That is not a convention: `enqueueOutbox`
   * is typed on `OutboxTemplate`, which is an `Extract` over the `automate-`
   * and `govern-` prefixes, and adding a credential-bearing template to it
   * would have to be done on purpose.
   */
  data: Record<string, unknown>;
}

/**
 * The exact bytes that get signed and sent.
 *
 * Returns a STRING, not an object, and every caller carries the string from
 * here to the socket. The signature covers the serialised body, so anything
 * that re-serialised it in between — a framework helpfully calling
 * `JSON.stringify` on an object again, with its own key order — would produce
 * a body whose signature does not verify, on every delivery, in a way that
 * only the receiver can see.
 *
 * Keys are written in a fixed order for the same reason.
 */
export function webhookBody(event: WebhookEvent): string {
  const occurredAt =
    event.occurredAt instanceof Date ? event.occurredAt.toISOString() : event.occurredAt;
  return JSON.stringify({
    id: event.id,
    event: event.event,
    tenantId: event.tenantId,
    occurredAt,
    requestId: event.requestId,
    recipients: event.recipients,
    data: event.data,
  });
}
