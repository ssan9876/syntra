/**
 * The closed catalogue of permissions. Stored as a string array on Role rather
 * than a join table: these are code-defined constants, not user data, so a
 * join table would cost a query without buying any integrity.
 */
export const PERMISSIONS = {
  DIRECTORY_READ: 'directory.read',
  DIRECTORY_WRITE: 'directory.write',
  /**
   * Removing a directory object outright, rather than deactivating it.
   *
   * Separate from `directory.write` because editing the directory and
   * destroying part of it are different acts, and only one of them can be
   * undone by doing the opposite. Everything else in this product
   * deactivates; this is the only permission that does not, and somebody
   * trusted to fix a misspelt display name has not thereby been trusted to
   * delete the account.
   */
  DIRECTORY_DELETE: 'directory.delete',
  IDENTITY_READ: 'identity.read',
  /** Read private HR contact fields such as a person's personal email. */
  IDENTITY_SENSITIVE_READ: 'identity.sensitive.read',
  IDENTITY_WRITE: 'identity.write',
  AUDIT_READ: 'audit.read',
  SECRETS_WRITE: 'secrets.write',
  RBAC_MANAGE: 'rbac.manage',
  TENANT_MANAGE: 'tenant.manage',
  /**
   * Issuing and revoking machine tokens.
   *
   * Separate from `directory.write` because issuing a credential that ACTS AS
   * an account is a different authority from editing that account's display
   * name -- the same distinction `directory.delete` already draws, and for the
   * same reason: somebody trusted to fix a misspelt name has not thereby been
   * trusted to hand out a credential that speaks as that account.
   *
   * A token holding this permission still cannot reach the token routes: see
   * `TOKEN_DENIED_ROUTES`. A credential that can mint credentials is a
   * credential whose revocation does not end its authority.
   */
  TOKEN_MANAGE: 'token.manage',
  /**
   * Updating the deployment itself: the version every tenant runs.
   *
   * Deliberately separate from `tenant.manage`, which is authority over ONE
   * tenant's configuration. This is authority over the installation -- one
   * customer's administrator restarting everybody, migrating everybody's
   * database, and choosing when everybody is signed out for a minute. In a
   * single-tenant deployment the two are held by the same person and the
   * distinction costs nothing; in a shared one, conflating them is a mistake
   * that only becomes visible after somebody makes it.
   */
  DEPLOYMENT_MANAGE: 'deployment.manage',
  SYNC_READ: 'sync.read',
  SYNC_MANAGE: 'sync.manage',
  ACCESS_READ: 'access.read',
  ACCESS_MANAGE: 'access.manage',
  /**
   * Deleting an application with an API token. A console session deletes
   * with `access.manage`, a fresh step-up and the name typed back; a token
   * cannot step up, so it needs this permission on its account AND named in
   * its own scopes. An empty scope list does not stand in for it.
   */
  ACCESS_DELETE: 'access.delete',
  POLICY_READ: 'policy.read',
  POLICY_MANAGE: 'policy.manage',
  /**
   * The request queue, the catalog as an administrator sees it, the grants and
   * the sweeps.
   */
  AUTOMATE_READ: 'automate.read',
  /**
   * Creating and editing products, workflows, resource owners and delegations;
   * confirming a sweep; deciding a `blocked_no_approver` request.
   */
  AUTOMATE_MANAGE: 'automate.manage',
  /** Submitting for somebody who is neither you nor your report. */
  AUTOMATE_REQUEST_ON_BEHALF: 'automate.request_on_behalf',
  /*
   * There is deliberately no `automate.approve`. Approval authority comes from
   * RESOLUTION -- being the manager, the owner, the named person, a delegate --
   * and never from a permission. A permission that conferred it would be a
   * tenant-wide right to approve anything, held by whoever holds the admin
   * role, which is the opposite of what an approval chain is for.
   *
   * Requesting for YOURSELF needs no permission either. Every portal user may
   * open the catalog; what they see there is the audience decision. A
   * permission in front of it would make an unconfigured tenant's catalog
   * empty for a second, unrelated reason, and nobody would know which.
   */
  /**
   * Reading who holds what, and why.
   *
   * Run history, drift, exceptions and the person-access view. Separate from
   * `provision.manage` because reading who holds what in the finance system is
   * a reasonable thing to grant an auditor, and changing a threshold is not --
   * lowering one is functionally the same as approving everything it would
   * have caught. Deliberately not inherited from `identity.read` either:
   * somebody who may read the person register is not thereby entitled to see
   * every entitlement that person holds in every target system.
   */
  PROVISION_READ: 'provision.read',
  /** Every configuration mutation, every apply and every confirmation. */
  PROVISION_MANAGE: 'provision.manage',
  /**
   * Completing or failing a lifecycle step that waits for a person, and
   * nothing else. The scope a ticket system's API token carries, so closing a
   * Jira or ServiceNow ticket does not need `provision.manage`.
   */
  LIFECYCLE_STEPS: 'lifecycle.steps',
  /** Snapshots, reports, findings, campaigns, violations. SCOPEABLE to an org unit. */
  GOVERN_READ: 'govern.read',
  /**
   * Build snapshots, create and close campaigns, confirm a revocation batch,
   * define functions and rules, assign findings, change a setting.
   */
  GOVERN_MANAGE: 'govern.manage',
  /**
   * Approve an SoD exception where its rule names no workflow. DELIBERATELY
   * distinct from `govern.manage`: administering the governance module and
   * accepting the organization's risk are different jobs, and a product that
   * conflates them hands risk acceptance to whoever configures the software.
   */
  GOVERN_ACCEPT_RISK: 'govern.accept_risk',
  /**
   * Produce a CSV or an evidence bundle. Distinct from `govern.read` because
   * reading a screen and walking out with a file are different acts with
   * different consequences, and only one of them is a copy.
   */
  GOVERN_EXPORT: 'govern.export',
  /**
   * Handling data-subject requests: opening a case, searching everything
   * linked to the person, taking their access bundle, restricting processing,
   * and requesting or approving an erasure.
   *
   * Separate from `identity.write` and `tenant.manage` because the person who
   * answers a subject's request -- a privacy officer -- is routinely neither
   * an HR administrator nor a tenant owner, and because the search it grants
   * reaches across every module (accounts, requests, audit) in a way no other
   * single permission does. Erasure still needs a SECOND holder to approve.
   */
  PRIVACY_MANAGE: 'privacy.manage',
  /**
   * Deleting a person outright, with everything that references them.
   *
   * RESTRICTED: held only through the built-in Data deletion role, which only
   * an Owner may assign. Owner itself does not hold it.
   */
  PERSON_PURGE: 'person.purge',
  /*
   * There is deliberately no `govern.review`. Review authority comes from
   * resolution, as approval authority does in Automate. A tenant-wide "may
   * certify anything" permission is not a thing anybody should hold.
   */
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS: Permission[] = Object.values(PERMISSIONS);

/**
 * Permissions no role may carry except the one built-in role made for it.
 * Never granted by "everything": Owner, presets and backfills leave them out.
 */
export const RESTRICTED_PERMISSIONS: readonly Permission[] = [PERMISSIONS.PERSON_PURGE];

export function isRestrictedPermission(value: string): boolean {
  return (RESTRICTED_PERMISSIONS as readonly string[]).includes(value);
}

/** What the Owner role is created with: the catalogue minus the restricted permissions. */
export const OWNER_PERMISSIONS: Permission[] = ALL_PERMISSIONS.filter(
  (permission) => !isRestrictedPermission(permission),
);

export function isPermission(value: string): value is Permission {
  return (ALL_PERMISSIONS as string[]).includes(value);
}
