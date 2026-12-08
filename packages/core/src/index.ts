export * from './config.js';
export * from './cookie-security.js';
export * from './list.js';
export * from './storable-text.js';
export * from './net/outbound.js';
export * from './net/guarded-fetch.js';
export * from './tenant-context.js';
export * from './tenant-reference.js';
export * from './tenant/tenant-service.js';
export * from './tenant/brand-service.js';
export * from './tenant/offboarding-service.js';
export * from './tenant/deletion-service.js';
export * from './tenant/email-domains.js';
export * from './tenant/sign-in-security.js';
export * from './health/readiness.js';
export * from './health/incidents.js';
export * from './health/attention.js';
export * from './update/update-service.js';
export * from './update/preflight.js';
export * from './deployment/restore-hold.js';
export * from './siem/stream-format.js';
export * from './siem/stream-service.js';
export * from './siem/stream-jobs.js';
export * from './siem/syslog-sender.js';
export * from './backup/agent-token.js';
export * from './backup/health.js';
export * from './backup/archive.js';
export * from './backup/manifest.js';
export * from './backup/retention.js';
export * from './health/version.js';
export * from './health/metrics.js';
export * from './health/error-class.js';
export * from './health/status.js';
export * from './health/insecure-defaults.js';
export * from './directory/user-service.js';
export * from './directory/welcome.js';
export * from './directory/directory-writeback.js';
export * from './directory/group-service.js';
export * from './directory/group-rules.js';
export * from './directory/org-unit-service.js';
export * from './audit/audit-service.js';
export * from './audit/audit-search.js';
export * from './audit/saved-views.js';
export * from './exports/export-service.js';
export * from './exports/support-bundle.js';
// Built-in reports, run now and on a schedule.
export * from './reports/definitions.js';
export * from './reports/report-service.js';
export * from './reports/schedule-service.js';
export * from './reports/jobs.js';
// Privacy: the data inventory (#69) and data-subject request cases (#70).
// Grepped workspace-wide before adding: none of these names is exported
// elsewhere in this package.
export * from './privacy/inventory.js';
export * from './privacy/inventory-doc.js';
export * from './privacy/subject-data.js';
export * from './privacy/erasure.js';
export * from './privacy/bundle.js';
export * from './privacy/dsar-service.js';
export * from './vault/master-key.js';
export * from './vault/vault-service.js';
export * from './vault/key-cache.js';
export * from './vault/key-management.js';
export * from './vault/vault-transit.js';
export * from './vault/aws-kms.js';
export * from './keys/signing-key-service.js';
export * from './keys/key-change.js';
export * from './keys/jobs.js';
export * from './identity/person-service.js';
export * from './identity/person-deletion.js';
export * from './identity/person-email.js';
export * from './identity/person-purge.js';
export * from './identity/person-match.js';
export * from './identity/population-drop.js';
export * from './identity/contract-service.js';
export * from './identity/csv-import.js';
export * from './rbac/permissions.js';
export * from './rbac/rbac-service.js';
export * from './auth/password.js';
export * from './auth/password-policy.js';
export * from './auth/breached-passwords.js';
export * from './auth/refresh-token.js';
export * from './auth/password-change.js';
export * from './auth/password-reset.js';
export * from './auth/password-sync.js';
// Everything except the two user-wide revokes: `endSessions` is the only way
// to end a user's sessions, because ending them without revoking the refresh
// tokens and telling the relying parties is the defect this whole slice
// exists to make unwritable.
export {
  createSession,
  isRecentElevation,
  isRecentSecondFactor,
  isSessionTokenLive,
  listSessionsForUser,
  readSession,
  readSessionPolicy,
  STEP_UP_MAX_AGE_MS,
  type SessionPolicy,
  resolveSession,
  SESSION_TOUCH_INTERVAL_MS,
  revokeSession,
  revokeSessionById,
  type ResolvedSession,
  type SessionAllowance,
  type SessionOrigin,
  type SessionScope,
  type SessionSummary,
} from './auth/session-service.js';
export * from './auth/end-sessions.js';
export * from './auth/api-token-service.js';
export * from './scim/resource.js';
export * from './scim/filter.js';
export * from './scim/filter-query.js';
export * from './scim/patch.js';
export * from './scim/bulk.js';
// authenticate() is deliberately NOT exported. It is the password half of
// authorize(), and a caller that reached it directly would skip policy
// evaluation, second factors and the audit event. authorize() is the door.
export type { AuthFailure, AuthResult } from './auth/login-service.js';
export { clearLockout, isLocked, lockedWhere, readLockout } from './auth/login-lockout.js';
export {
  clearFactorLockout,
  factorLockedUntil,
  factorLockMinutes,
  FACTOR_LOCK_THRESHOLD,
} from './auth/factor-lockout.js';
export { isServiceAccount, mustRenewPassword, passwordWasUsedBefore } from './auth/password-ageing.js';
export type { AgeingPolicy } from './auth/password-ageing.js';
export { renewExpiredPassword } from './auth/password-renewal.js';
export type { RenewOutcome } from './auth/password-renewal.js';
export type { LockoutPolicy, LockoutState } from './auth/login-lockout.js';
export * from './auth/authorize.js';
export * from './auth/last-use.js';
export type { LdapBindInput, LdapCredential } from './auth/ldap-bind.js';
export type { RadiusAuthInput, RadiusRequestFacts } from './auth/radius-auth.js';
// Only the read. `issueAttempt` plus `authorize({ kind: 'continue' })` is a
// second door into an allow: an attempt issued by hand names its own userId,
// scope and required factor, and satisfying it yields a session at that scope
// with no primary authentication and no policy evaluation ever having run.
// Nothing calls it today; Access II adds exactly the protocol adapters the
// spec says must not have a second way in. The routes legitimately read an
// attempt to find out what it was for, so that much is exported.
export { ATTEMPT_FACTOR_TRIES, findAttempt } from './auth/attempt-service.js';
export type { AttemptPurpose, ResolvedAttempt } from './auth/attempt-service.js';
export * from './auth/mfa/relying-party.js';
export * from './auth/mfa/types.js';
export * from './auth/mfa/registry.js';
export * from './auth/mfa/totp.js';
export * from './auth/mfa/email-otp.js';
export * from './auth/mfa/webauthn.js';
export * from './auth/mfa/recovery-codes.js';
export * from './policy/types.js';
export * from './policy/device-match.js';
export * from './policy/ip-match.js';
export * from './policy/time-window.js';
export * from './policy/evaluate.js';
export * from './policy/policy-service.js';
export * from './policy/context.js';
export * from './policy/impact.js';
export * from './policy/negotiate.js';
export * from './notify/notification-service.js';
export * from './notify/mail-transport.js';
export * from './notify/mail-check.js';
export * from './notify/delivery.js';
export * from './notify/templates/index.js';
export * from './notify/webhook-event.js';
export * from './notify/security-events.js';
export * from './notify/security-policy.js';
export * from './audit/credential-events.js';
export * from './credentials/index.js';
export * from './notify/webhook-jobs.js';
export * from './notify/webhook-retry.js';
export * from './notify/webhook-service.js';
export * from './notify/webhook-signature.js';
export * from './chat/messages.js';
export * from './chat/slack-signature.js';
export * from './chat/slack-api.js';
export * from './chat/connection-service.js';
export * from './chat/link-service.js';
export * from './chat/chat-outbox.js';
export * from './chat/chat-jobs.js';
export * from './chat/slack-actions.js';
export * from './jobs/scheduler.js';
export * from './jobs/enqueue-for-row.js';
export * from './jobs/cancellation.js';
export * from './jobs/job-health.js';
export * from './sync/mapping.js';
export * from './sync/correlate.js';
export * from './sync/diff.js';
export * from './sync/guard.js';
export * from './sync/defaults.js';
export * from './sync/source-service.js';
export * from './sync/run-service.js';
export * from './sync/apply.js';
export * from './sync/jobs.js';

// Provision -- Sources: the HR feed.
//
// Grepped workspace-wide before adding, as every block above was: none of
// `mapPersonRecord`, `unassignablePersonFields`, `ASSIGNABLE_PERSON_FIELDS`,
// `ASSIGNABLE_CONTRACT_FIELDS`, `createPersonSource`, `setPersonMappings`,
// `personMappingsFor`, `deletePersonSource`, `diffPersons`,
// `evaluatePersonGuard`, `previewImportRun`, `applyImportRun`,
// `skipImportChange`, `listImportRuns`, `queueImportRun`,
// `applyPersonSourceSchedule`, `runPersonImportJob`, `PERSON_IMPORT_JOB`,
// `FEED_MODES` or `ABSENT_FROM_FILE` appears anywhere else in this package.
//
// `sync/` names the same CONCEPTS -- `previewRun`, `applyRun`, `skipChange`,
// `listRuns`, `SYNC_JOB`, `ASSIGNABLE_FIELDS`, `unassignableFields` -- and
// every one of them is deliberately spelled differently here. That is the
// collision which has bitten this codebase four times: under TS2308 the barrel
// exports NEITHER side, silently, so the import pipeline would compile, pass
// its own tests, and be unreachable from `apps/api`.
//
// `APPLY_ORDER` and `ExistingPerson`/`ExistingContract` were renamed to
// `PERSON_IMPORT_APPLY_ORDER` and `ExistingSourcePerson`/
// `ExistingSourceContract` for the same reason: nothing collides with them
// today, and both were general enough that something eventually would.
export * from './person-source/mapping.js';
export * from './person-source/source-service.js';
export * from './person-source/diff.js';
export * from './person-source/guard.js';
export * from './person-source/run-service.js';
export * from './person-source/jobs.js';
export * from './person-source/duplicate-review.js';
export * from './person-source/reference-data.js';
export * from './identity/field-classification.js';
export * from './access/application-service.js';
export * from './access/application-icon.js';
export * from './access/application-delete.js';
export * from './access/catalog/index.js';
export * from './access/assignment-service.js';
export * from './access/resolve.js';
export * from './access/effective-org-unit.js';
export * from './access/claims/types.js';
export * from './access/claims/resolve.js';
export * from './access/claims/collect.js';
export * from './access/claim-mapping-service.js';
export * from './access/saml-config-service.js';
export * from './access/browser-binding.js';
export * from './access/saml-request-service.js';
export * from './access/saml-session-service.js';
export * from './access/oidc-store.js';
export * from './access/protocol-base.js';
export * from './access/logout-token.js';
export * from './access/logout-delivery.js';
export * from './access/saml-logout.js';
export * from './access/logout-jobs.js';
export * from './access/oidc-client-service.js';
export * from './access/authorization-decision-service.js';
export * from './access/ldap/app-password-service.js';
export * from './access/ldap/ldap-config-service.js';
export * from './access/ldap/ldap-directory.js';
export * from './access/ldap/ldap-throttle.js';
export * from './access/ldap/ldap-activity.js';
export * from './access/radius/radius-config-service.js';
export * from './access/ssh/openssh.js';
export * from './access/ssh/ssh-ca-service.js';
export * from './access/ssh/ssh-config-service.js';
export * from './access/ssh/ssh-certificate-service.js';
export * from './access/proxy/proxy-config-service.js';
export * from './access/proxy/proxy-token.js';
export * from './access/proxy/proxy-session.js';
export * from './federation/routing.js';
// upstreamClientSecret is exported because the federation flow needs it to
// complete a token exchange. No route returns its value.
export * from './federation/upstream-service.js';
export * from './federation/federation-request-service.js';
export * from './federation/jit-service.js';
export * from './federation/group-mapping.js';
export * from './kerberos/kerberos-service.js';
export * from './provision/condition.js';
export * from './provision/templates.js';
export * from './provision/names.js';
// Member by member, not `export *`: `provision/types.js` declares a
// `ContractFacts` — the whole contract row the rule engine reads — and
// `policy/types.js` already exports a different `ContractFacts`, the four-field
// subset an authentication policy may look at. A star export of both is
// TS2308, and the barrel silently stops exporting the name at all. Everything
// inside `provision/` imports it from `./types.js` by its own name; only this
// barrel needs the alias.
//
// Anything added to `provision/types.js` must be added here too.
export type {
  AccountStatus,
  ActualState,
  Attribution,
  ContractFacts as ProvisionContractFacts,
  DesiredAccount,
  DesiredState,
  DraftDriftFinding,
  DriftKind,
  EnforcementMode,
  KnownAccount,
  KnownHolding,
  LadderSettings,
  PersonFacts,
  PlannedAction,
  ProfileFacts,
  RevocationOrderFacts,
  RuleFacts,
  TargetObject,
  UnprocessableKind,
} from './provision/types.js';
export * from './provision/desired.js';
export * from './provision/reconcile.js';
export * from './provision/plan.js';
// Member by member, not `export *`, and for the same reason as
// `provision/types.js` above: `sync/guard.js` already exports `GuardInput`
// and `GuardVerdict`. A star export of both is TS2308 twice over, and the
// barrel then exports neither name at all — the guard would compile, pass its
// own tests, and be unreachable from outside the package.
//
// The names are aliased rather than renamed at the source, because inside
// `provision/` there is only one guard and `GuardInput` is what it is called;
// the ambiguity exists only at the barrel.
export {
  GUARDED_ACTION_TYPES,
  evaluateProvisionGuard,
} from './provision/guard.js';
export type {
  GuardThresholds,
  GuardInput as ProvisionGuardInput,
  GuardVerdict as ProvisionGuardVerdict,
} from './provision/guard.js';
// Grepped for every exported name against the existing barrel before adding
// these two lines: `ContractFacts` (Task 7) and `GuardInput`/`GuardVerdict`
// (Task 10) both collided with `sync/`, and under TS2308 the barrel exports
// NEITHER side silently. Nothing in these two modules collides today.
export * from './provision/target-service.js';
export * from './provision/target-migration.js';
export * from './provision/target-health.js';
export * from './provision/target-write-stop.js';
export * from './provision/tenant-write-stop.js';
export * from './provision/write-stop-expiry.js';
export * from './provision/target-maintenance.js';
export * from './provision/adapter-rollout.js';
export * from './provision/placement-service.js';
export * from './provision/exclusion-service.js';
export * from './provision/adoption-service.js';
export * from './provision/entitlement-service.js';
// Grepped as well: `previewProvisionRun`, `ProvisionRunInFlightError`,
// `PreviewProvisionRunOptions` and `ProvisionRunSummary` appear nowhere else in
// the workspace. `sync/run-service.js` exports `previewRun`, which is a
// different name -- the collision that has bitten this slice twice is two
// modules choosing the SAME name, and under TS2308 the barrel then exports
// neither.
export * from './provision/run-service.js';
export * from './provision/run-cancellation.js';
// Grepped, as the three lines above were: none of `claimSyntraUsers`,
// `applySyntraUserAction`, `enqueuePairedSync`, `ClaimSummary`,
// `SYNTRA_USER_LINK_SUBJECT` or the five error classes appears anywhere else
// in the workspace. `sync/` and `provision/` naming the same concept is what
// collided twice on this slice, and under TS2308 the barrel then exports
// NEITHER side, silently.
export * from './provision/syntra-user.js';
// Grepped workspace-wide before adding, as the four lines above were: none of
// `applyProvisionRun`, `resolveInFlightActions`, `backoffMs`,
// `generateInitialPassword`, `ApplyOptions`, `InitialPasswordPolicy`,
// `ProvisionRunNotAppliableError` or `ProvisionRunNotConfirmableError` appears
// anywhere else in the workspace. `sync/apply.js` exports `applyChange`, which
// is a different name — the collision that has bitten this slice twice is two
// modules choosing the SAME name, and under TS2308 the barrel then exports
// neither.
export * from './provision/apply.js';
export * from './provision/credential-pickup.js';
export * from './provision/action-approval.js';
// Grepped workspace-wide before adding, as the five lines above were: none of
// `PROVISION_JOB`, `ProvisionJobPayload`, `provisionJobPayload`,
// `provisionScheduleKey`, `SchedulableTarget`, `applyTargetSchedule`,
// `removeTargetSchedule`, `runProvisionJob`, `registerProvisionJobs`,
// `RunProvisionJobOptions` or `STALE_RUN_MS` appears anywhere else in the
// workspace. `sync/jobs.js` exports `SYNC_JOB`, `syncScheduleKey`,
// `applySourceSchedule` and `registerSyncJobs` -- different names for the same
// concepts, which is the collision that has bitten this slice twice; under
// TS2308 the barrel would then export NEITHER side, silently.
export * from './provision/jobs.js';
export * from './provision/person-receipts.js';
export * from './lifecycle/operation-service.js';
export * from './lifecycle/onboarding-service.js';
export * from './lifecycle/verification.js';
export * from './lifecycle/management.js';
export * from './lifecycle/jobs.js';
export * from './lifecycle/policy.js';
export * from './rbac/presets.js';
export * from './lifecycle/simulation-service.js';
export * from './lifecycle/retention.js';
export * from './lifecycle/legal-hold.js';
export * from './lifecycle/case-management.js';
export * from './lifecycle/handoff-event.js';
export * from './lifecycle/handoff.js';
export * from './provision/desired-state-loader.js';
// Member by member, not `export *`, and for the same reason as
// `provision/types.js` and `provision/guard.js` above: `policy/impact.js`
// ALREADY exports `previewRuleImpact` and `RuleImpact` -- the policy
// simulator's blast-radius preview, a different function answering a
// different question. A star export of both is TS2308 twice over, and under
// TS2308 the barrel exports NEITHER side, silently: the provisioning preview
// would compile, pass its own tests, and be unreachable from `apps/api`, and
// so would the policy one it collided with.
//
// Fourth barrel collision on this slice. The names are aliased here rather
// than renamed at the source, because inside `provision/` there is one rule
// impact and `previewRuleImpact` is what it is called; the ambiguity exists
// only at the barrel. Route code imports the aliases.
//
// `explainPersonAccess`, `previewAccountProfile`, `PersonAccess`,
// `PersonAccessEntitlement`, `ProfilePreview` and `RULE_IMPACT_SAMPLE_SIZE`
// were each grepped workspace-wide and appear nowhere else.
export {
  RULE_IMPACT_SAMPLE_SIZE,
  explainPersonAccess,
  previewAccountProfile,
  previewRuleImpact as previewProvisionRuleImpact,
} from './provision/explain.js';
export type {
  PersonAccess,
  PersonAccessEntitlement,
  ProfilePreview,
  RuleImpact as ProvisionRuleImpact,
} from './provision/explain.js';
export { previewContainerForFacts } from './provision/preview-container.js';
export {
  containersForOrgUnit,
  containersForTarget,
  materialiseOrgUnit,
  unmaterialiseOrgUnit,
  validateContainerDn,
} from './provision/org-unit-container-service.js';
export type { OrgUnitContainerView } from './provision/org-unit-container-service.js';
export {
  AD_OU_NAME_MAX_LENGTH,
  deriveMirroredDns,
  mirrorPreview,
  switchAllToMirrored,
  switchToMirrored,
  syncMirroredContainers,
  targetPlacesAccountsInContainers,
} from './provision/org-unit-mirror.js';
export type {
  MirrorPreview,
  MirrorPreviewUnit,
  MirrorProblem,
  MirrorSyncReport,
  NotSwitchedToMirrored,
  SwitchAllToMirroredOutcome,
  SwitchedToMirrored,
  SwitchToMirroredOutcome,
} from './provision/org-unit-mirror.js';
export { dnDepth, planContainerStructure, rebaseDn } from './provision/container-structure.js';
export type {
  ContainerPreview,
  ContainerPreviewFacts,
} from './provision/preview-container.js';

// Automate — the request catalog, its approval chains, and the grants they
// produce. Every name below was grepped workspace-wide before being exported
// through this barrel: two modules exporting one name through one barrel makes
// TypeScript export NEITHER, silently (TS2308), which this repo has been bitten
// by four times.
export * from './automate/types.js';
export * from './automate/audience.js';
export * from './automate/form.js';
export * from './automate/duration.js';
export * from './automate/approvers.js';
export * from './automate/notify.js';
export * from './tasks/actions.js';
export * from './tasks/task-service.js';
export * from './automate/catalog-service.js';
export * from './tasks/actions.js';
export * from './tasks/task-service.js';
export * from './automate/workflow-service.js';
export * from './automate/eligibility.js';
export * from './automate/fulfil.js';
export * from './automate/request-service.js';
export * from './automate/decision-service.js';
export * from './automate/reflect.js';
export * from './automate/sweep-guard.js';
export * from './automate/sweep-service.js';
export * from './automate/grant-expiry.js';
export * from './automate/delegation-service.js';
export * from './automate/jobs.js';

// Govern — access governance: inventory, campaigns and segregation of duties.
export * from './govern/types.js';
export * from './govern/freshness.js';
export * from './govern/attribute.js';
export * from './govern/diff.js';
export * from './govern/collect.js';
export * from './govern/readable.js';
export * from './govern/snapshot-service.js';
export * from './govern/finding-service.js';
export * from './govern/drift-link.js';
export * from './govern/orphan-service.js';
export * from './govern/dormancy-service.js';
export * from './govern/rule-mining.js';
export * from './govern/role-mining-service.js';
export * from './govern/audit-integrity.js';
export * from './govern/settings-service.js';
export * from './govern/report-service.js';
export * from './govern/export-service.js';
export * from './govern/jobs.js';
export * from './govern/scope.js';
export * from './govern/sod.js';
export * from './govern/sod-service.js';
export * from './govern/decision-service.js';
export * from './govern/reviewer-service.js';
export * from './govern/campaign-service.js';
export * from './govern/graph.js';
export * from './govern/exception-service.js';
export * from './govern/dispatch.js';
export * from './govern/revocation-service.js';
// Member by member, not `export *`, and for the THIRD time in this barrel.
// `revocation-guard.ts` exports `GuardInput`, `GuardVerdict` and
// `GuardThresholds`, and the barrel already has all three:
//   `export * from './sync/guard.js'`            -> GuardInput, GuardVerdict
//   the `provision/guard.js` block above         -> GuardThresholds
// A star export here is TS2308 twice over plus a duplicate-export error, and
// under TS2308 the barrel then exports NEITHER side of the ambiguous names —
// so Directory Sync's guard types would disappear from the public surface
// without anybody's build failing.
//
// `evaluateRevocationGuard` does not collide, but it is enumerated here rather
// than left to a star export because a module that is half-starred and
// half-enumerated is how the next name added to it silently fails to leave the
// package, which is the same defect one level along.
export { evaluateRevocationGuard } from './govern/revocation-guard.js';
export type {
  GuardInput as GovernGuardInput,
  GuardVerdict as GovernGuardVerdict,
  GuardThresholds as GovernGuardThresholds,
} from './govern/revocation-guard.js';

// Separation of duties for privileged administrative changes, and break-glass.
export * from './privileged/change-control.js';
export * from './privileged/rbac-handlers.js';
export * from './privileged/auth-policy.js';
export * from './privileged/break-glass.js';
export * from './privileged/jobs.js';
