export type ObjectType = 'user' | 'group' | 'orgUnit';

/**
 * One object as the source presented it. Attributes are always arrays because
 * that is what LDAP returns, regardless of what the schema claims about
 * single-valued attributes.
 */
export interface SourceRecord {
  /** Immutable identifier. Never the DN — a DN changes when an object moves. */
  anchor: string;
  objectType: ObjectType;
  dn: string;
  attributes: Record<string, string[]>;
  /** Present on groups: the DNs of members, resolved to anchors by the reader. */
  memberDns?: string[];
  /**
   * Set when the source returned this object but the connector could not read
   * it completely enough to diff against safely — an Active Directory group
   * whose membership came back range-truncated, say.
   *
   * The record is still returned rather than dropped, because the difference
   * between "this object is gone" and "we could not read this object" is the
   * difference between a correct deactivation and a catastrophic one. A reader
   * seeing this must count the record as read, exclude it from the diff, and
   * never treat it as absent.
   */
  readFailure?: string;
  /**
   * Groups this account holds through a nested group, each with the DNs of
   * the account's own direct groups that confer it (`via`). A group can be
   * held both directly and through nesting; it is listed here either way.
   *
   * Absent on every connector that does not read transitive membership.
   * `memberOf` stays the DIRECT list: a grant or a revoke writes a direct
   * membership and nothing else.
   */
  inheritedMemberships?: { dn: string; via: string[] }[];
}

export interface ConnectionResult {
  ok: boolean;
  message: string;
  sampleCounts?: Record<ObjectType, number>;
  /** Which of the rights a target connector needs it could confirm. */
  rights?: ConnectorRight[];
  /** Document-driven targets: the first page's accounts, as Syntra reads them. */
  preview?: AccountPreview;
}

export interface AccountPreview {
  /** Up to five accounts from the first page. */
  accounts: {
    anchor: string;
    /** The correlation key, or the anchor when the document reads none. */
    name: string;
    enabled: boolean | null;
    attributes: Record<string, string[]>;
  }[];
  /** First-page items left out: excluded by `account.exclude`, or with no anchor. */
  skipped: number;
  /** Top-level fields of the first item that the document does not read. */
  unreadFields: string[];
}

export interface SchemaDescriptor {
  objectClasses: string[];
  attributes: string[];
}

/**
 * Every action Provision can propose.
 *
 * The failure mode of this subsystem is *mass* action -- a misconfigured
 * source, an inverted condition, an HR export that ran against an empty
 * staging database. The characteristic accident is not one wrong person, it
 * is four thousand. Every action but one can be walked back.
 *
 * The exception is `delete_account`, the last rung of the leaver ladder: set
 * per target (`deleteAfterDays`), proposed only for an account that is already
 * disabled, counted by the guard against its own threshold, and refused by
 * every connector that cannot perform it. Active Directory keeps a deleted
 * object in its Deleted Objects container and Entra ID keeps a deleted user
 * for 30 days, which is the only walk-back there is.
 */
export type ProvisionActionType =
  /**
   * The one action that names an OBJECT rather than a person: it carries a
   * `dn` and a null `personId`.
   *
   * Emitted only for a container an administrator explicitly materialised --
   * Ruling P9 (revised). Provision still never creates a container to satisfy
   * a rendered template, and cannot: the emission path reads an
   * `OrgUnitContainer` row, and the template rungs of the placement ladder
   * hold none.
   */
  | 'create_container'
  /**
   * Renames or re-parents ONE container, with everything inside it, through
   * LDAP modifyDN. Names an object, like `create_container`: a `fromDn`, a
   * `toDn` and a null `personId`.
   *
   * Emitted only for an `OrgUnitContainer` row whose `dn` changed after the
   * target confirmed it -- a mirrored unit renamed or re-parented, or a manual
   * row switched to mirrored. Moving the OU rather than creating a second one
   * is what keeps the accounts, the group policy links and the delegations
   * that hang off it; no container is ever deleted, so the alternative
   * leaves an empty husk behind in the directory.
   */
  | 'move_container'
  | 'create_account'
  | 'update_account'
  | 'enable_account'
  | 'disable_account'
  | 'archive_account'
  /** Deletes a disabled account at the target. See the note above. */
  | 'delete_account'
  | 'rename_account'
  | 'grant_entitlement'
  | 'revoke_entitlement'
  | 'deactivate_syntra_user'
  | 'reactivate_syntra_user';

/** The eleven that reach a connector, in the order enforcement applies them. */
export const CONNECTOR_ACTION_TYPES = [
  // First, and not alphabetically: a container has to exist before an account
  // can be created in it or moved into it. An account applied ahead of its
  // container fails, and would fail again on every subsequent run.
  'create_container',
  // Beside the creates, and ordered with them by depth (`plan.ts`): a unit
  // moved under a parent created in the same run needs the parent first, and
  // a child created under a unit renamed in the same run needs the rename
  // first.
  'move_container',
  'create_account',
  'update_account',
  'enable_account',
  'disable_account',
  'archive_account',
  'delete_account',
  'rename_account',
  'grant_entitlement',
  'revoke_entitlement',
] as const satisfies readonly ProvisionActionType[];

/**
 * The two that call no connector at all. They are writes to Syntra's own
 * directory, and are therefore the only two that apply inside a single
 * transaction with their audit event and need no in-flight resolution.
 */
export const SYNTRA_ONLY_ACTION_TYPES = [
  'deactivate_syntra_user',
  'reactivate_syntra_user',
] as const satisfies readonly ProvisionActionType[];

/**
 * A tagged union rather than a bag of attributes with a mode flag, because
 * the operations a target supports are genuinely different operations.
 *
 * `actionId` is on every operation: it is the id of the ProvisionAction row
 * that proposed this write, and the connector records it on the object it
 * creates wherever the target offers somewhere to put it. That is what makes
 * a non-idempotent create safe to retry.
 *
 * `update_account` carries the COMPLETE set of managed attributes, not a
 * delta. The connector writes desired state, so receiving the same
 * `update_account` twice performs the same write twice and leaves the same
 * result -- which is what makes retry free for the majority of operations.
 *
 * `create_account` carries a correlation key and no anchor, because the
 * anchor does not exist yet; it comes back in the result. Every other
 * operation carries an anchor, because by then it does.
 *
 * `create_account.initialPassword` is supplied by the caller and never
 * invented by the connector. A password the connector generates internally is
 * a password that is written to the directory and then dropped on the floor:
 * nothing carries it back out, so no account Provision creates is usable by
 * the person it was created for, and the target's `initialPasswordPolicy` and
 * `initialPasswordDelivery` settings have nothing behind them. The caller
 * generates it, seals it into the vault and delivers it (Task 14).
 *
 * `archive_account.entitlementDns` is the set Provision manages for that
 * account, resolved by the caller. The connector iterates THAT list, never the
 * object's own `memberOf`: "Provision manages this target" and "Provision
 * manages every group in this target" are different claims and only the first
 * is ever true (spec section 12), and archiving is the closest thing to
 * destructive in the ladder (spec section 9), which is the last place to widen
 * a remit.
 */
export type WriteOperation =
  | {
      op: 'create_container';
      actionId: string;
      /**
       * The container to create, in full. The connector creates THIS and
       * nothing above it: a missing parent is `not_found`, never an
       * invitation to build the tree, which is the implicit creation Ruling
       * P9 forbids.
       */
      dn: string;
    }
  | {
      op: 'move_container';
      actionId: string;
      /** Where the container is now, in full. */
      fromDn: string;
      /**
       * Where it goes, in full: a new RDN, a new parent, or both. The parent
       * must already exist -- a missing one is `not_found`, exactly as for
       * `create_container`, and the caller orders a create of it first.
       */
      toDn: string;
    }
  | {
      op: 'create_account';
      actionId: string;
      correlationKey: string;
      attributes: Record<string, string[]>;
      enabled: boolean;
      /** Generated by the caller, never by the connector. Never logged. */
      initialPassword: string;
      /**
       * The profile's `requirePasswordChangeAtFirstSignIn`, for a connector
       * whose target can express it (`firstSignInPasswordChange` says which).
       * Absent means "not asked", and a connector that honours it treats that
       * as false: the flag is only ever turned ON by the caller saying so.
       */
      requirePasswordChange?: boolean;
    }
  | {
      op: 'update_account';
      actionId: string;
      anchor: string;
      attributes: Record<string, string[]>;
    }
  | { op: 'enable_account'; actionId: string; anchor: string }
  | { op: 'disable_account'; actionId: string; anchor: string; reason: string }
  | {
      op: 'archive_account';
      actionId: string;
      anchor: string;
      /** The DNs of the entitlements Provision manages for this account. */
      entitlementDns: string[];
    }
  | {
      op: 'delete_account';
      actionId: string;
      anchor: string;
    }
  | {
      op: 'rename_account';
      actionId: string;
      anchor: string;
      correlationKey: string;
    }
  | {
      op: 'grant_entitlement';
      actionId: string;
      anchor: string;
      entitlementId: string;
    }
  | {
      op: 'revoke_entitlement';
      actionId: string;
      anchor: string;
      entitlementId: string;
    };

/**
 * Writing back to the system a user was READ from.
 *
 * Deliberately not part of `WriteOperation`. That union is documented as
 * "every action Provision can propose" and carries a safety argument these
 * operations do not share: every action in it has to be one that four thousand
 * instances of can be walked back, bar one confirmable, thresholded delete. A
 * password change is one person, initiated by that person, and is not
 * something a misconfigured rule can propose four thousand of. Folding it in
 * would also hand it Provision's retry policy, under which a retried change
 * carrying a stale current password fails identically on every attempt while
 * looking transient.
 *
 * Neither password is ever logged, returned, or included in a message. The
 * failure classification here is deliberately coarse for the same reason: the
 * directory's own diagnostic text for a rejected password can quote policy
 * detail, and it is mapped to one of these before it goes anywhere.
 */
export type WritebackFailure =
  /** The bind as the user was refused: the current password is wrong. */
  | 'wrong_password'
  /** The directory refused the new password: complexity, history, min age. */
  | 'policy'
  /** The bind cannot do this -- rights, or an unencrypted connection. */
  | 'unauthorized'
  /** The anchor resolves to no object, or to more than one. */
  | 'not_found'
  /** This source cannot do this at all. */
  | 'unsupported'
  | 'transient';

export interface WritebackResult {
  ok: boolean;
  /**
   * Safe to show a user and safe to log. Never the directory's raw diagnostic,
   * and never anything derived from either password.
   */
  message: string;
  failure?: WritebackFailure;
}

export interface ChangePasswordInput {
  anchor: string;
  /** Verified by the directory, never by us. */
  currentPassword: string;
  newPassword: string;
}

export interface SetEnabledInput {
  anchor: string;
  enabled: boolean;
  /** Recorded on the object where the target offers somewhere to put it. */
  reason: string;
}

/**
 * A source connector that can write a narrow, closed set of changes back.
 *
 * Separate from `Connector` because most sources cannot do this and should not
 * have to pretend: a source is configured for reading, and write-back is an
 * explicit opt-in with its own rights and its own failure modes.
 */
/**
 * Deleting one directory object, named by its anchor.
 *
 * Deliberately NOT a `ProvisionActionType`, and the distinction is worth
 * stating next to the invariant that forbids one. That invariant is about the
 * PLANNER: actions computed from state, applied in bulk, where the
 * characteristic accident is four thousand objects and not one. Nothing here
 * is computed. A human names a single object and confirms it, which is the
 * same shape as `changePassword` and belongs on the same path.
 *
 * The planner's own `delete_account` is a different path: a leaver's
 * disabled account, `deleteAfterDays` after departure, under the guard.
 */
export interface DeleteObjectInput {
  anchor: string;
}

export interface SourceWriteback<C> {
  changePassword(config: C, input: ChangePasswordInput): Promise<WritebackResult>;
  setEnabled(config: C, input: SetEnabledInput): Promise<WritebackResult>;
  deleteObject(config: C, input: DeleteObjectInput): Promise<WritebackResult>;
}

export interface ResetPasswordInput {
  anchor: string;
  /** Never logged, returned, or included in a message. */
  newPassword: string;
  /** Ask the target to make the person choose another at next sign-in. */
  requireChange: boolean;
}

/**
 * Setting the password on a provisioned account, with no current password.
 *
 * Not a `WriteOperation`, for the reasons given on `WritebackFailure`: one
 * person, one write, no retry. Called only for a target with `syncPassword`
 * on, whose bind holds the target's reset right.
 *
 * `failure: 'unsupported'` means the target will not take a password for this
 * account at all (an Entra ID user synced from on-premises AD), and the caller
 * reports it as skipped.
 */
export interface TargetPasswordReset<C> {
  resetPassword(config: C, input: ResetPasswordInput): Promise<WritebackResult>;
}

/**
 * A closed set decided by the connector, not a string the run pattern-matches.
 * Only the connector knows whether an LDAP `busy` or an HTTP 429 is worth
 * another attempt; getting the classification into the connector, where the
 * target-specific knowledge is, is what keeps the retry logic in the run
 * generic.
 */
export type WriteFailure =
  | 'transient'
  | 'throttled'
  | 'conflict'
  | 'rejected'
  | 'unauthorized'
  | 'not_found';

export interface WriteResult {
  ok: boolean;
  message: string;
  /** Present on a successful create: the target's identifier for the object. */
  anchor?: string;
  failure?: WriteFailure;
  /** Honoured on `throttled`, where the target supplies one. */
  retryAfterMs?: number;
}

/**
 * `transient` is retried, `throttled` is retried after `retryAfterMs`, and
 * nothing else is.
 */
export function isRetryable(failure: WriteFailure | undefined): boolean {
  return failure === 'transient' || failure === 'throttled';
}

/**
 * One of the rights the bind needs, and whether `test` could confirm it.
 *
 * Spec section 18: the service account should hold only the rights it needs,
 * and `test` reports which of those it could not exercise, so an
 * over-privileged bind is a visible choice rather than a default.
 *
 * `unverified` is a third state and not a polite `granted`. A server that does
 * not publish effective rights cannot be read as having granted them, and
 * collapsing the two would turn "we could not tell" into "yes".
 */
export interface ConnectorRight {
  right:
    | 'createUser'
    | 'modifyUser'
    | 'moveUser'
    | 'modifyMembership'
    /** Entra ID: membership of role-assignable groups (RoleManagement.ReadWrite.Directory). */
    | 'modifyRoleAssignableMembership';
  status: 'granted' | 'denied' | 'unverified';
  detail: string;
}

/** The grantable things a target offers. */
export interface DiscoveredEntitlement {
  /** The target's immutable identifier. Never the display name. */
  externalId: string;
  /**
   * The target's distinguished name for this object, as read.
   *
   * Not the identity -- `externalId` is, and a rename changes this and not
   * that. It is here because Active Directory reports a user's memberships as
   * a list of DNs and never as objectGUIDs, so without it there is no way to
   * turn a membership list back into entitlement ids, and every lookup misses
   * in a way no test notices.
   */
  dn: string;
  type: 'group' | 'licence' | 'role';
  displayName: string;
  description?: string;
  /**
   * Whether Provision can grant and revoke this entitlement at all.
   *
   * Absent means yes -- every connector that predates the field manages
   * everything it lists. The Entra connector sets it false on a dynamic
   * group, which it lists so the catalog says what the group is rather than
   * pretending it is not there, and never grants.
   */
  manageable?: boolean;
  /** Why not, when `manageable` is false. Safe to show. */
  unmanageableReason?: string;
  /** How the target decides who holds it. Absent when the target has one kind. */
  membershipKind?: 'assigned' | 'dynamic';
  /**
   * Entra ID's kind of group. Absent for every other target.
   *
   * `mailEnabledSecurity` and `distribution` have their membership managed in
   * Exchange Online and are listed `manageable: false`.
   */
  groupKind?: EntraGroupKind;
  /** Synced from on-premises Active Directory: listed `manageable: false`. */
  onPremisesSynced?: boolean;
  /** Entra ID role-assignable group. */
  roleAssignable?: boolean;
  /** Whether the group has groups as members. Absent when not read. */
  hasGroupMembers?: boolean;
  /**
   * Why a membership write would be refused NOW, though the entitlement is
   * manageable: a permission the connection lacks. A plan refuses the grant or
   * revoke with this reason; granting the permission clears it.
   */
  writeRefusal?: string;
}

export type EntraGroupKind = 'security' | 'microsoft365' | 'mailEnabledSecurity' | 'distribution';

export interface Connector<C> {
  test(config: C): Promise<ConnectionResult>;
  discoverSchema(config: C): Promise<SchemaDescriptor>;
  read(config: C): AsyncIterable<SourceRecord>;
  write(config: C, op: WriteOperation): Promise<WriteResult>;
}

/**
 * A target connector is a Connector plus one member.
 *
 * `read` is not a leftover here. It is how Provision learns what the target
 * currently holds, which is the input to reconciliation: the same paged,
 * anchor-normalising reader Directory Sync uses to pull Active Directory in
 * is what Provision uses to ask the target what it thinks is true. A target
 * connector that could only write would have no way to converge.
 */
export interface TargetConnector<C> extends Connector<C> {
  /** The grantable things this target offers: groups, licences, roles. */
  listEntitlements(config: C): AsyncIterable<DiscoveredEntitlement>;

  /**
   * The containers this target holds -- organizational units and containers --
   * so that an account can be placed only where something already exists.
   *
   * Read, never inferred. Deriving the set from the DNs of the accounts the
   * target returned makes an empty-but-real container invisible, and on a
   * first run against an empty target makes EVERY container invisible: every
   * person becomes `container_missing`, the run proposes nothing, and the
   * container can never become visible because no account can ever be created
   * in it. That is a deadlock wearing a safety argument.
   *
   * The check must not skip itself when the set comes back empty either. Spec
   * section 6 is explicit that silently creating organizational units in
   * somebody else's domain is not a thing this product does, and a check that
   * disables itself on the one input that should trigger it is a fail-open on
   * exactly that (Ruling P9). An empty set from a reachable target means the
   * target genuinely has no containers, and that is a configuration error
   * somebody needs to be told about by name.
   */
  listContainers(config: C): AsyncIterable<{ dn: string }>;

  /**
   * Whether this target places accounts in containers at all.
   *
   * DECLARED, never inferred from `listContainers` coming back empty -- the
   * paragraph above is exactly why an empty list cannot be allowed to switch
   * the container check off. Active Directory answers `true`, and an empty
   * container list from it is still a configuration error somebody is told
   * about by name. Entra ID and SCIM answer `false`: they hold users in one
   * flat collection, so there is no container to check, none to report as
   * `container_missing`, and none a manual move could name. A document-driven
   * HTTP target answers `true` only when its document describes containers.
   *
   * Required, and synchronous with no I/O, so that a new connector cannot
   * forget to say, and so that answering it can never be the thing that
   * fails. Before this existed every flat target dropped every person as
   * `container_missing` and could never create an account through a run.
   */
  placesAccountsInContainers(config: C): boolean;

  /**
   * Every member of one entitlement, in full, or a throw.
   *
   * **Never a partial list.** Half a membership read as a whole one is the
   * single most dangerous value in this subsystem: a group with 4,000 members
   * that reads as 1,500 makes the diff propose granting it to 2,500 people or
   * revoking it from them, depending on which way the rules fall. Active
   * Directory truncates above `MaxValRange` and the walk that completes it can
   * fail partway, so the contract here is all or an exception -- and the run
   * marks the entitlement `unreadable`, which makes every rule naming it
   * unresolvable rather than silently narrower.
   *
   * On the interface rather than as a loose export because the run has to call
   * it through whatever connector it was handed, and a check the fake cannot
   * exercise is a check nothing tests.
   */
  readEntitlementMembers(config: C, entitlementDn: string): Promise<string[]>;
}

/**
 * A normalized observation made after target work. `complete` is deliberately
 * separate from "the account was found": a connector that cannot finish a
 * group-membership read must leave the lifecycle step awaiting manual review,
 * not turn a partial picture into a successful verification.
 */
export interface TargetReadBack {
  account: SourceRecord | null;
  entitlementIds: string[];
  /** Null means the adapter read the account but cannot prove enabled state. */
  enabled: boolean | null;
  complete: boolean;
}

/**
 * Whether a record says its account is enabled, in the three spellings
 * targets use: SCIM's `active`, a plain `enabled`, Graph's `accountEnabled`
 * (all `'true'`/`'false'`), and Active Directory's `userAccountControl` bit.
 * Null when the record carries none of them, which is "cannot tell" and not
 * "disabled".
 */
export function observedEnabled(record: SourceRecord): boolean | null {
  const active =
    first(record, 'active') ?? first(record, 'enabled') ?? first(record, 'accountEnabled');
  if (active !== undefined) {
    if (active.toLowerCase() === 'true') return true;
    if (active.toLowerCase() === 'false') return false;
  }
  const uac = first(record, 'userAccountControl');
  if (uac !== undefined && /^\d+$/.test(uac)) return (Number(uac) & 2) === 0;
  return null;
}

/**
 * The read-back contract shared by every target adapter.
 *
 * The adapters already own the hard protocol work (paged account reads and
 * all-or-error entitlement membership reads). Keeping this composition here
 * means every target gets the same completeness rule and callers never infer
 * completion from a successful mutation alone.
 */
export async function readBackTarget<C>(
  connector: TargetConnector<C>,
  config: C,
  anchor: string,
): Promise<TargetReadBack> {
  // A connector that can read ONE account back does so: one GET and one
  // membership walk instead of an enumeration of the whole directory and a
  // membership read of every group in it. The completeness rule is the
  // connector's to honour and is documented on `TargetReadBack`.
  const own = (connector as Partial<{ readBack: (config: C, anchor: string) => Promise<TargetReadBack> }>)
    .readBack;
  if (typeof own === 'function') return own.call(connector, config, anchor);

  return readBackByEnumeration(connector, config, anchor);
}

/**
 * Read-back for a connector with no single-object read: walk the account
 * collection for the anchor, then complete the observation.
 *
 * Exported for a connector whose `readBack` is only sometimes cheaper — the
 * document-driven HTTP connector has one exactly when its document declares
 * `account.read` — so it can fall back here without recursing through
 * `readBackTarget`.
 */
export async function readBackByEnumeration<C>(
  connector: TargetConnector<C>,
  config: C,
  anchor: string,
): Promise<TargetReadBack> {
  let account: SourceRecord | null = null;
  for await (const candidate of connector.read(config)) {
    if (candidate.anchor === anchor) {
      account = candidate;
      break;
    }
  }
  if (!account) return { account: null, entitlementIds: [], enabled: null, complete: true };
  return completeReadBack(connector, config, account);
}

/**
 * Everything read-back needs beyond the account itself: its enabled state,
 * and the entitlements that name it -- all of them, or `complete: false`.
 */
export async function completeReadBack<C>(
  connector: TargetConnector<C>,
  config: C,
  account: SourceRecord,
): Promise<TargetReadBack> {
  const anchor = account.anchor;
  const enabled = observedEnabled(account);

  const entitlementIds: string[] = [];
  try {
    for await (const entitlement of connector.listEntitlements(config)) {
      const members = await connector.readEntitlementMembers(config, entitlement.dn);
      // Entitlement APIs frequently expose membership as a DN or object ID,
      // while Syntra's stable correlation value is the record anchor. Accept
      // either representation, but derive the alternate only from the
      // observed account rather than guessing a target-specific format.
      if (members.includes(anchor) || members.includes(account.dn)) {
        entitlementIds.push(entitlement.externalId);
      }
    }
  } catch {
    return { account, entitlementIds: [...entitlementIds].sort(), enabled, complete: false };
  }
  // A successful account enumeration is not a complete account-state
  // observation when the target did not publish whether it is enabled.
  return { account, entitlementIds: entitlementIds.sort(), enabled, complete: enabled !== null };
}

/**
 * First value of an attribute, matched case-insensitively because LDAP
 * attribute names are case-insensitive and servers differ on what they return.
 */
export function first(
  record: SourceRecord,
  attribute: string,
): string | undefined {
  const wanted = attribute.toLowerCase();
  for (const [key, values] of Object.entries(record.attributes)) {
    if (key.toLowerCase() === wanted) return values[0];
  }
  return undefined;
}
