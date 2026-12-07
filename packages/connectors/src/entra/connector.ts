import { createHash } from 'node:crypto';
import type {
  ConnectionResult,
  ConnectorRight,
  DiscoveredEntitlement,
  EntraGroupKind,
  ResetPasswordInput,
  SchemaDescriptor,
  SourceRecord,
  TargetConnector,
  TargetPasswordReset,
  TargetReadBack,
  WritebackResult,
  WriteOperation,
  WriteResult,
} from '../types.js';
import {
  ENTRA_ATTRIBUTE_MAP,
  correlationFilterPath,
  correlationSelect,
  resolveEntraConfig,
  entraUserPrincipalName,
  type EntraConnection,
  type EntraCorrelationField,
  type EntraManagedAttribute,
  type EntraTargetConfig,
} from './config.js';
import {
  GRAPH_BATCH_LIMIT,
  GraphTokenError,
  ROLE_ASSIGNABLE_PERMISSION,
  canWriteRoleAssignableGroups,
  classifyGraph,
  graphAccessToken,
  graphBatch,
  graphErrorMessage,
  graphFailureMessage,
  graphPaginate,
  graphRequest,
  graphRetryAfterMs,
  odataLiteral,
  type GraphResponse,
} from './graph.js';

/**
 * Microsoft Entra ID, natively, through Microsoft Graph v1.0.
 *
 * The successor to the shipped `entra-id` document for the `httpJson`
 * connector, which keeps working. The document could not express the four
 * things this connector exists for: an idempotent create that finds the
 * object a previous attempt made; a membership read per user that is
 * complete or marked as not; a refusal to touch a dynamic group; and a
 * read-back after every write that says when it could not finish.
 *
 * Every target connector is handed its vault value as `bindPassword` by core.
 * For this connector that value is the application's client SECRET.
 */
type Config = EntraTargetConfig & { bindPassword: string };

/** The advanced-query headers Graph wants for `$search` and extension filters. */
const EVENTUAL = { consistencylevel: 'eventual' } as const;

const GRAPH_PROPERTY: Record<EntraManagedAttribute, string> = ENTRA_ATTRIBUTE_MAP;
const SYNTRA_NAME = new Map<string, EntraManagedAttribute>(
  (Object.entries(ENTRA_ATTRIBUTE_MAP) as [EntraManagedAttribute, string][]).map(
    ([syntra, graph]) => [graph, syntra],
  ),
);

/** The `$select` for a user read: identity, state, marker, managed fields. */
function userSelect(connection: EntraConnection): string {
  return [
    'id',
    'userPrincipalName',
    'accountEnabled',
    correlationSelect(connection.correlationField),
    ...connection.managedAttributes.map((name) => GRAPH_PROPERTY[name]),
  ].join(',');
}

const GROUP_SELECT =
  'id,displayName,description,securityEnabled,mailEnabled,groupTypes,membershipRule,isAssignableToRole,onPremisesSyncEnabled';

function asString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function markerOf(item: Record<string, unknown>, field: EntraCorrelationField): string | undefined {
  if (field === 'employeeId') return asString(item.employeeId);
  const bag = item.onPremisesExtensionAttributes;
  if (bag === null || typeof bag !== 'object') return undefined;
  return asString((bag as Record<string, unknown>)[field]);
}

/** Where the marker goes in a create body. */
/**
 * `employeeId` is limited to 16 characters by Microsoft Graph. Provision
 * action ids are UUIDs, so retain a short test id as-is but use the first 96
 * bits of SHA-256 for normal action ids. This is deterministic (a retry finds
 * the first write) and has an astronomically lower collision chance than a
 * 16-character truncation of a UUID.
 */
function markerForAction(field: EntraCorrelationField, actionId: string): string {
  if (field !== 'employeeId' || actionId.length <= 16) return actionId;
  return createHash('sha256').update(actionId).digest('base64url').slice(0, 16);
}

function markerBody(field: EntraCorrelationField, marker: string): Record<string, unknown> {
  return field === 'employeeId'
    ? { employeeId: marker }
    : { onPremisesExtensionAttributes: { [field]: marker } };
}

/**
 * A Graph user as a `SourceRecord`.
 *
 * Attributes carry the Syntra names, plus `userPrincipalName` (the
 * correlation key), `accountEnabled` and `enabled` as `'true'`/`'false'`
 * (which `observedEnabled` and the run both read), and the provenance marker
 * under `correlationMarker` so `resolveInFlightActions` can adopt a landed
 * create. `memberOf` holds DIRECT group ids; `dn` is the UPN because Entra has
 * no tree and the run keys everything on a dn.
 */
function toRecord(
  connection: EntraConnection,
  item: Record<string, unknown>,
  memberOf: string[] | undefined,
  readFailure: string | undefined,
): SourceRecord | null {
  const anchor = asString(item.id);
  if (anchor === undefined) return null;
  const upn = asString(item.userPrincipalName) ?? anchor;
  const attributes: Record<string, string[]> = { userPrincipalName: [upn] };
  const enabled = item.accountEnabled;
  if (typeof enabled === 'boolean') {
    attributes.accountEnabled = [String(enabled)];
    attributes.enabled = [String(enabled)];
  }
  for (const [graph, value] of Object.entries(item)) {
    const syntra = SYNTRA_NAME.get(graph);
    const text = asString(value);
    if (syntra !== undefined && text !== undefined) attributes[syntra] = [text];
  }
  const marker = markerOf(item, connection.correlationField);
  if (marker !== undefined) attributes.correlationMarker = [marker];
  if (memberOf !== undefined) attributes.memberOf = memberOf;
  return {
    anchor,
    objectType: 'user',
    dn: upn,
    attributes,
    ...(readFailure === undefined ? {} : { readFailure }),
  };
}

function failed(response: GraphResponse): WriteResult {
  const failure = classifyGraph(response.status, response.body);
  const after = graphRetryAfterMs(response.headers);
  return {
    ok: false,
    message: graphFailureMessage(response.status, response.body),
    failure,
    ...(failure === 'throttled' && after !== undefined ? { retryAfterMs: after } : {}),
  };
}

/** A thrown transport error, as the run's retryable classification. */
function thrown(cause: unknown): WriteResult {
  if (cause instanceof GraphTokenError) {
    return {
      ok: false,
      message: cause.message,
      failure: cause.status === 401 || cause.status === 403 || cause.status === 400 ? 'unauthorized' : 'transient',
    };
  }
  return {
    ok: false,
    message: cause instanceof Error ? cause.message : String(cause),
    failure: 'transient',
  };
}

interface GroupFacts {
  id: string;
  displayName: string;
  description?: string;
  securityEnabled: boolean;
  mailEnabled: boolean;
  dynamic: boolean;
  membershipRule?: string;
  kind: EntraGroupKind;
  roleAssignable: boolean;
  onPremisesSynced: boolean;
}

/**
 * Graph's four kinds of group, from the three properties that decide them.
 * `Unified` in `groupTypes` is a Microsoft 365 group whatever else is set; a
 * group that is neither security- nor mail-enabled is read as security.
 */
function kindOf(types: string[], securityEnabled: boolean, mailEnabled: boolean): EntraGroupKind {
  if (types.includes('Unified')) return 'microsoft365';
  if (mailEnabled && securityEnabled) return 'mailEnabledSecurity';
  if (mailEnabled) return 'distribution';
  return 'security';
}

function groupFacts(item: Record<string, unknown>): GroupFacts | null {
  const id = asString(item.id);
  const displayName = asString(item.displayName);
  if (id === undefined || displayName === undefined) return null;
  const types = Array.isArray(item.groupTypes) ? item.groupTypes.map(String) : [];
  const description = asString(item.description);
  const membershipRule = asString(item.membershipRule);
  const securityEnabled = item.securityEnabled === true;
  const mailEnabled = item.mailEnabled === true;
  return {
    id,
    displayName,
    ...(description === undefined ? {} : { description }),
    securityEnabled,
    mailEnabled,
    dynamic: types.includes('DynamicMembership'),
    ...(membershipRule === undefined ? {} : { membershipRule }),
    kind: kindOf(types, securityEnabled, mailEnabled),
    roleAssignable: item.isAssignableToRole === true,
    onPremisesSynced: item.onPremisesSyncEnabled === true,
  };
}

/**
 * Why Graph cannot write this group's membership at all, or undefined.
 *
 * Each of these has its members decided somewhere else: a dynamic group by
 * its rule, an on-premises group by the sync from Active Directory, a mail-
 * enabled security group or a distribution list by Exchange Online. A grant
 * is refused by Graph, and a revoke would be undone at the next evaluation.
 */
function membershipNotWritable(group: GroupFacts): string | undefined {
  if (group.dynamic) return 'dynamic membership group, whose members Entra sets from a rule';
  if (group.onPremisesSynced) {
    return 'synced from on-premises Active Directory, where its members are changed';
  }
  if (group.kind === 'mailEnabledSecurity') {
    return 'mail-enabled security group, whose members are managed in Exchange Online';
  }
  if (group.kind === 'distribution') {
    return 'distribution group, whose members are managed in Exchange Online';
  }
  return undefined;
}

/** Why `groupScope` leaves a group out of the catalog, or undefined. */
function outOfScope(connection: EntraConnection, group: GroupFacts): string | undefined {
  if (connection.groupScope.securityEnabledOnly && !group.securityEnabled) {
    return 'not a security group: groupScope.securityEnabledOnly is set';
  }
  if (
    !connection.groupScope.includeMailEnabled &&
    (group.kind === 'mailEnabledSecurity' || group.kind === 'distribution')
  ) {
    return 'mail-enabled: groupScope.includeMailEnabled is not set';
  }
  return undefined;
}

/** Why a group is not manageable here, or undefined when it is. */
function unmanageableReason(
  connection: EntraConnection,
  group: GroupFacts,
): string | undefined {
  return membershipNotWritable(group) ?? outOfScope(connection, group);
}

const roleAssignableRefusal = (displayName: string) =>
  `${displayName} is a role-assignable group. The app registration lacks ${ROLE_ASSIGNABLE_PERMISSION}. Grant admin consent for it.`;

function toEntitlement(
  group: GroupFacts,
  reason: string | undefined,
  roleWritable: boolean | null,
  hasGroupMembers?: boolean,
): DiscoveredEntitlement {
  return {
    externalId: group.id,
    // No tree here. Memberships come back as ids, so the id is what a
    // membership resolves against.
    dn: group.id,
    type: 'group',
    displayName: group.displayName,
    ...(group.description === undefined ? {} : { description: group.description }),
    manageable: reason === undefined,
    ...(reason === undefined ? {} : { unmanageableReason: reason }),
    membershipKind: group.dynamic ? 'dynamic' : 'assigned',
    groupKind: group.kind,
    onPremisesSynced: group.onPremisesSynced,
    roleAssignable: group.roleAssignable,
    ...(hasGroupMembers === undefined ? {} : { hasGroupMembers }),
    // Only when the token SAYS the permission is missing. A token that does
    // not list its permissions leaves the write to Graph to judge.
    ...(group.roleAssignable && roleWritable === false
      ? { writeRefusal: roleAssignableRefusal(group.displayName) }
      : {}),
  };
}

/** Reads every id of one collection, or throws. */
async function walkIds(connection: EntraConnection, path: string): Promise<string[]> {
  const ids: string[] = [];
  for await (const item of graphPaginate(connection, path, { $select: 'id', $top: '999' })) {
    const id = asString(item.id);
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

/** Reads the whole direct membership of one user, or throws. */
async function directGroupIds(connection: EntraConnection, anchor: string): Promise<string[]> {
  return walkIds(connection, `/users/${encodeURIComponent(anchor)}/memberOf/microsoft.graph.group`);
}

/**
 * One id list per key, through `$batch`, twenty sub-requests at a time.
 *
 * A sub-request that failed, or whose own page walk could not be finished,
 * yields an error string for that key and a list for every other -- the
 * caller decides what a failure means for its record. Nothing here throws
 * for a single key's sake, because dropping the batch would drop nineteen
 * keys that read cleanly. `what` names the read in the error.
 */
async function idListsFor(
  connection: EntraConnection,
  requests: { key: string; path: string }[],
  what: string,
): Promise<Map<string, string[] | { error: string }>> {
  const out = new Map<string, string[] | { error: string }>();
  for (let start = 0; start < requests.length; start += GRAPH_BATCH_LIMIT) {
    const chunk = requests.slice(start, start + GRAPH_BATCH_LIMIT);
    let answers;
    try {
      answers = await graphBatch(
        connection,
        chunk.map((request, index) => ({
          id: String(index + 1),
          method: 'GET' as const,
          url: `${request.path}?$select=id&$top=999`,
        })),
      );
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : String(cause);
      for (const request of chunk) out.set(request.key, { error });
      continue;
    }

    for (const [index, request] of chunk.entries()) {
      const answer = answers.get(String(index + 1));
      if (answer === undefined || answer.status >= 400) {
        out.set(request.key, {
          error: `the ${what} read ${
            answer === undefined ? 'was not answered' : graphFailureMessage(answer.status, answer.body)
          }`,
        });
        continue;
      }
      const body = answer.body as { value?: unknown; '@odata.nextLink'?: unknown } | null;
      if (!Array.isArray(body?.value)) {
        out.set(request.key, { error: `the ${what} read did not answer with a "value" array` });
        continue;
      }
      if (typeof body['@odata.nextLink'] === 'string' && body['@odata.nextLink'] !== '') {
        // More than one page. Finish the walk outside the batch -- all or
        // nothing, as `graphPaginate` guarantees.
        try {
          out.set(request.key, await walkIds(connection, request.path));
        } catch (cause) {
          out.set(request.key, {
            error: `the ${what} read could not be completed: ${
              cause instanceof Error ? cause.message : String(cause)
            }`,
          });
        }
        continue;
      }
      const ids: string[] = [];
      for (const item of body.value) {
        const id = asString((item as { id?: unknown } | null)?.id);
        if (id !== undefined) ids.push(id);
      }
      out.set(request.key, ids);
    }
  }
  return out;
}

/** The direct memberships of a set of users. */
function membershipsFor(
  connection: EntraConnection,
  anchors: string[],
): Promise<Map<string, string[] | { error: string }>> {
  return idListsFor(
    connection,
    anchors.map((anchor) => ({
      key: anchor,
      path: `/users/${encodeURIComponent(anchor)}/memberOf/microsoft.graph.group`,
    })),
    'membership',
  );
}

/** Every group a set of users holds, directly or through nesting. */
function transitiveMembershipsFor(
  connection: EntraConnection,
  anchors: string[],
): Promise<Map<string, string[] | { error: string }>> {
  return idListsFor(
    connection,
    anchors.map((anchor) => ({
      key: anchor,
      path: `/users/${encodeURIComponent(anchor)}/transitiveMemberOf/microsoft.graph.group`,
    })),
    'nested membership',
  );
}

/**
 * Which groups sit inside each of `groupIds`, at any depth, into `cache`.
 * A group whose read failed is cached as null: its holders are still
 * reported as holding it through nesting, with no group named as the path.
 */
async function readNesting(
  connection: EntraConnection,
  groupIds: string[],
  cache: Map<string, Set<string> | null>,
): Promise<void> {
  const unread = groupIds.filter((id) => !cache.has(id));
  if (unread.length === 0) return;
  const nested = await idListsFor(
    connection,
    unread.map((id) => ({
      key: id,
      path: `/groups/${encodeURIComponent(id)}/transitiveMembers/microsoft.graph.group`,
    })),
    'group nesting',
  );
  for (const id of unread) {
    const answer = nested.get(id);
    cache.set(id, Array.isArray(answer) ? new Set(answer) : null);
  }
}

/**
 * The groups an account holds through nesting, from its direct and its
 * transitive memberships. `via` is the account's own direct groups that sit
 * inside the group; empty when the nesting read failed.
 */
function inheritedOf(
  direct: string[],
  transitive: string[],
  nesting: Map<string, Set<string> | null>,
): { dn: string; via: string[] }[] {
  const own = new Set(direct);
  const out: { dn: string; via: string[] }[] = [];
  for (const groupId of [...new Set(transitive)].sort()) {
    const inside = nesting.get(groupId) ?? null;
    const via = inside === null ? [] : direct.filter((d) => d !== groupId && inside.has(d)).sort();
    // A direct membership with no nested path is just a direct membership.
    if (own.has(groupId) && via.length === 0) continue;
    out.push({ dn: groupId, via });
  }
  return out;
}

/** `GET /groups/{id}`, for the facts a grant or a revoke needs. */
async function readGroup(
  connection: EntraConnection,
  id: string,
): Promise<{ group: GroupFacts } | { response: GraphResponse }> {
  const response = await graphRequest(connection, {
    method: 'GET',
    path: `/groups/${encodeURIComponent(id)}`,
    query: { $select: GROUP_SELECT },
  });
  if (response.status >= 400) return { response };
  const group = groupFacts((response.body ?? {}) as Record<string, unknown>);
  if (group === null) {
    return { response: { ...response, status: 502, body: null } };
  }
  return { group };
}

async function revokeMembership(
  connection: EntraConnection,
  groupId: string,
  anchor: string,
): Promise<WriteResult> {
  const response = await graphRequest(connection, {
    method: 'DELETE',
    path: `/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(anchor)}/$ref`,
  });
  if (response.status < 400) return { ok: true, message: 'membership removed' };
  if (response.status !== 404) return failed(response);
  // 404 is ambiguous: the membership edge, the user, or the group. Only the
  // last of those is a failure -- an absent membership is the state a revoke
  // asks for, and revoking it twice must succeed twice.
  const group = await readGroup(connection, groupId);
  if ('response' in group) {
    return group.response.status === 404
      ? {
          ok: false,
          message: `the group no longer exists: ${graphFailureMessage(404, response.body)}`,
          failure: 'not_found',
        }
      : failed(group.response);
  }
  return { ok: true, message: 'membership already absent' };
}

async function grantMembership(
  connection: EntraConnection,
  groupId: string,
  anchor: string,
  cache: Map<string, GroupFacts>,
): Promise<WriteResult> {
  let group = cache.get(groupId);
  if (group === undefined) {
    const read = await readGroup(connection, groupId);
    if ('response' in read) return failed(read.response);
    group = read.group;
    cache.set(groupId, group);
  }
  if (group.dynamic) {
    // Refused before any request is made. Graph would refuse it too, but
    // with a 400 whose classification is `rejected` either way; saying why
    // is the difference between an administrator fixing the rule and
    // wondering what was wrong with the request.
    return {
      ok: false,
      message: `${group.displayName} is a dynamic group. Its membership cannot be changed here.`,
      failure: 'rejected',
    };
  }
  const notWritable = membershipNotWritable(group);
  if (notWritable !== undefined) {
    return {
      ok: false,
      message: `Group "${group.displayName}" not granted: ${notWritable}.`,
      failure: 'rejected',
    };
  }
  if (group.roleAssignable && (await canWriteRoleAssignableGroups(connection)) === false) {
    return { ok: false, message: roleAssignableRefusal(group.displayName), failure: 'unauthorized' };
  }
  const response = await graphRequest(connection, {
    method: 'POST',
    path: `/groups/${encodeURIComponent(groupId)}/members/$ref`,
    body: {
      '@odata.id': `${connection.graphBaseUrl.replace(/\/$/, '')}/directoryObjects/${encodeURIComponent(anchor)}`,
    },
  });
  if (response.status < 400) return { ok: true, message: 'membership added' };
  if (
    response.status === 400 &&
    /already exist/i.test(graphErrorMessage(response.body))
  ) {
    // Idempotent: the state the grant asked for is the state there is.
    return { ok: true, message: 'membership already present' };
  }
  return failed(response);
}

/**
 * Finds the object a previous attempt at this action created, by its marker.
 *
 * `$filter` on `employeeId` is an ordinary query; on an extension attribute
 * it is an advanced one and needs `ConsistencyLevel: eventual` and `$count`.
 * A query that fails is reported as such rather than read as "not found",
 * because "not found" is what leads to a second create.
 */
async function findByMarker(
  connection: EntraConnection,
  actionId: string,
): Promise<{ anchor: string | null } | { response: GraphResponse }> {
  const advanced = connection.correlationField !== 'employeeId';
  const response = await graphRequest(connection, {
    method: 'GET',
    path: '/users',
    query: {
      $filter: `${correlationFilterPath(connection.correlationField)} eq ${odataLiteral(actionId)}`,
      $select: 'id',
      $top: '2',
      ...(advanced ? { $count: 'true' } : {}),
    },
    ...(advanced ? { headers: EVENTUAL } : {}),
  });
  if (response.status >= 400) return { response };
  const value = (response.body as { value?: unknown } | null)?.value;
  if (!Array.isArray(value)) return { response: { ...response, status: 502 } };
  const anchor = asString((value[0] as { id?: unknown } | undefined)?.id);
  return { anchor: anchor ?? null };
}

/**
 * Graph can accept a POST before its marker filter sees the new object. On a
 * duplicate-UPN response, resolve the UPN and insist on the expected marker
 * before adopting it; an unrelated pre-existing account is never adopted.
 */
async function findConflictCreate(
  connection: EntraConnection,
  upn: string,
  marker: string,
): Promise<string | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await graphRequest(connection, {
      method: 'GET', path: '/users',
      query: { $filter: `userPrincipalName eq ${odataLiteral(upn)}`, $select: `id,${correlationSelect(connection.correlationField)}`, $top: '2' },
    });
    if (response.status < 400) {
      const item = (response.body as { value?: unknown } | null)?.value;
      if (Array.isArray(item)) {
        const found = item[0];
        if (found && typeof found === 'object' && markerOf(found as Record<string, unknown>, connection.correlationField) === marker) {
          return asString((found as Record<string, unknown>).id) ?? null;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  return null;
}

/** `userPrincipalName` from the correlation key, or why it cannot be. */
function principalName(
  connection: EntraConnection,
  correlationKey: string,
): { upn: string } | { message: string } {
  return entraUserPrincipalName(connection, correlationKey);
}

function managedBody(
  connection: EntraConnection,
  attributes: Record<string, string[]>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const name of connection.managedAttributes) {
    const values = attributes[name];
    if (values === undefined) continue;
    // `null` clears the property; an empty list is how "no value" arrives.
    body[GRAPH_PROPERTY[name]] = values[0] ?? null;
  }
  return body;
}

async function patchUser(
  connection: EntraConnection,
  anchor: string,
  body: Record<string, unknown>,
  what: string,
): Promise<WriteResult> {
  const response = await graphRequest(connection, {
    method: 'PATCH',
    path: `/users/${encodeURIComponent(anchor)}`,
    body,
  });
  if (response.status >= 400) return failed(response);
  return { ok: true, message: what };
}

/**
 * `DELETE /users/{id}`, only for a user Graph reports disabled.
 *
 * Read first: the planner proposed this against an account it saw disabled,
 * and a user somebody has since re-enabled is not a leaver's dead account.
 * A user already gone (404 on either request) is the state asked for.
 */
async function deleteUser(connection: EntraConnection, anchor: string): Promise<WriteResult> {
  const path = `/users/${encodeURIComponent(anchor)}`;
  const current = await graphRequest(connection, {
    method: 'GET',
    path,
    query: { $select: 'id,accountEnabled' },
  });
  if (current.status === 404) return { ok: true, message: 'account already deleted' };
  if (current.status >= 400) return failed(current);
  const enabled = (current.body as { accountEnabled?: unknown } | null)?.accountEnabled;
  if (enabled !== false) {
    return {
      ok: false,
      message: `Not deleted: account ${anchor} is enabled in Entra ID. Disable it first.`,
      failure: 'rejected',
    };
  }
  const response = await graphRequest(connection, { method: 'DELETE', path });
  if (response.status === 404) return { ok: true, message: 'account already deleted' };
  if (response.status >= 400) return failed(response);
  return { ok: true, message: 'account deleted' };
}

export interface EntraTargetConnector extends TargetConnector<Config> {
  /**
   * The state of one account after a write: identity, managed fields,
   * enabled state and DIRECT memberships. `complete` is false when the
   * membership read failed; `account` is null when Graph does not (yet) show
   * the object, which is an honest "not observed" and never a verification.
   */
  readBack(config: Config, anchor: string): Promise<TargetReadBack>;
  /**
   * Server-side search of the group catalog, for a picker. Groups outside
   * `groupScope` and dynamic groups are returned marked `manageable: false`
   * with the reason, rather than dropped, so a rule author can see why the
   * group they were looking for cannot be named.
   */
  searchEntitlements(
    config: Config,
    input: { query: string; top?: number },
  ): Promise<DiscoveredEntitlement[]>;
}

const UNVERIFIED_DETAIL =
  'Not verified: Graph does not publish application permissions. Record admin consent in the readiness check.';

const unverifiedRights = (): ConnectorRight[] =>
  (['createUser', 'modifyUser', 'moveUser', 'modifyMembership'] as const).map((right) => ({
    right,
    status: 'unverified',
    detail: UNVERIFIED_DETAIL,
  }));

/**
 * Role-assignable groups, read from the token's own `roles` claim: the one
 * permission a client-credentials token does publish.
 */
function roleAssignableRight(writable: boolean | null): ConnectorRight {
  if (writable === null) {
    return {
      right: 'modifyRoleAssignableMembership',
      status: 'unverified',
      detail: 'Not verified: the access token does not list its permissions.',
    };
  }
  return writable
    ? {
        right: 'modifyRoleAssignableMembership',
        status: 'granted',
        detail: `${ROLE_ASSIGNABLE_PERMISSION} is granted.`,
      }
    : {
        right: 'modifyRoleAssignableMembership',
        status: 'denied',
        detail: `${ROLE_ASSIGNABLE_PERMISSION} is not granted. Grants and revokes on role-assignable groups are refused.`,
      };
}

export const entraTargetConnector: EntraTargetConnector = {
  async test(raw): Promise<ConnectionResult> {
    const connection = resolveEntraConfig(raw);
    try {
      await graphAccessToken(connection);
    } catch (cause) {
      return {
        ok: false,
        message:
          cause instanceof GraphTokenError
            ? `credential refused: ${cause.message}`
            : `the token endpoint could not be reached: ${cause instanceof Error ? cause.message : String(cause)}`,
      };
    }
    try {
      const probe = async (path: string): Promise<{ count: number } | { message: string }> => {
        const response = await graphRequest(connection, {
          method: 'GET',
          path,
          query: { $top: '1', $select: 'id' },
        });
        if (response.status === 401) {
          return { message: `credential refused on ${path}: ${graphFailureMessage(401, response.body)}` };
        }
        if (response.status === 403) {
          return {
            message: `Admin consent missing on ${path}: ${graphFailureMessage(403, response.body)}. Grant admin consent for User.ReadWrite.All, GroupMember.ReadWrite.All and Group.Read.All.`,
          };
        }
        if (response.status >= 400) {
          return { message: `${path}: ${graphFailureMessage(response.status, response.body)}` };
        }
        const value = (response.body as { value?: unknown } | null)?.value;
        return { count: Array.isArray(value) ? value.length : 0 };
      };
      const users = await probe('/users');
      if ('message' in users) return { ok: false, message: users.message };
      const groups = await probe('/groups');
      if ('message' in groups) return { ok: false, message: groups.message };
      return {
        ok: true,
        message: `Connected to Microsoft Graph at ${connection.graphBaseUrl} for tenant ${connection.tenantId}`,
        sampleCounts: { user: users.count, group: groups.count, orgUnit: 0 },
        rights: [...unverifiedRights(), roleAssignableRight(await canWriteRoleAssignableGroups(connection))],
      };
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
  },

  async discoverSchema(raw): Promise<SchemaDescriptor> {
    const connection = resolveEntraConfig(raw);
    return {
      objectClasses: ['user', 'group'],
      attributes: ['userPrincipalName', 'accountEnabled', ...connection.managedAttributes].sort(),
    };
  },

  async *read(raw): AsyncIterable<SourceRecord> {
    const connection = resolveEntraConfig(raw);
    let buffer: Record<string, unknown>[] = [];
    /** Group id to the groups nested inside it, read once per walk. */
    const nesting = new Map<string, Set<string> | null>();

    const flush = async function* (): AsyncIterable<SourceRecord> {
      if (buffer.length === 0) return;
      const items = buffer;
      buffer = [];
      const anchors = items.map((item) => asString(item.id)).filter((id): id is string => id !== undefined);
      const memberships = await membershipsFor(connection, anchors);
      // Direct and transitive, both or neither: an account whose nested
      // holdings could not be read is incomplete, so the run skips it rather
      // than granting directly what it may already hold through a group.
      const transitive = await transitiveMembershipsFor(
        connection,
        anchors.filter((anchor) => Array.isArray(memberships.get(anchor))),
      );
      await readNesting(
        connection,
        [...new Set([...transitive.values()].flatMap((ids) => (Array.isArray(ids) ? ids : [])))],
        nesting,
      );
      for (const item of items) {
        const anchor = asString(item.id);
        if (anchor === undefined) continue;
        const membership = memberships.get(anchor);
        const all = transitive.get(anchor);
        let record: SourceRecord | null;
        if (!Array.isArray(membership)) {
          record = toRecord(
            connection,
            item,
            undefined,
            membership === undefined ? 'the membership read was not answered' : membership.error,
          );
        } else if (!Array.isArray(all)) {
          record = toRecord(
            connection,
            item,
            undefined,
            all === undefined ? 'the nested membership read was not answered' : all.error,
          );
        } else {
          record = toRecord(connection, item, membership, undefined);
          if (record) record.inheritedMemberships = inheritedOf(membership, all, nesting);
        }
        if (record) yield record;
      }
    };

    for await (const item of graphPaginate(connection, '/users', {
      $select: userSelect(connection),
      $top: '999',
    })) {
      buffer.push(item);
      if (buffer.length >= GRAPH_BATCH_LIMIT) yield* flush();
    }
    yield* flush();
  },

  async *listEntitlements(raw): AsyncIterable<DiscoveredEntitlement> {
    const connection = resolveEntraConfig(raw);
    const roleWritable = await canWriteRoleAssignableGroups(connection);
    let buffer: GroupFacts[] = [];

    // Whether each group has groups as members: one `$top=1` read per group,
    // twenty to a `$batch`. A failed read leaves the flag out rather than
    // failing the catalog; nothing decides a write on it.
    const flush = async function* (): AsyncIterable<DiscoveredEntitlement> {
      if (buffer.length === 0) return;
      const groups = buffer;
      buffer = [];
      let answers: Map<string, { status: number; body: unknown }> = new Map();
      try {
        answers = await graphBatch(
          connection,
          groups.map((group, index) => ({
            id: String(index + 1),
            method: 'GET' as const,
            url: `/groups/${encodeURIComponent(group.id)}/members/microsoft.graph.group?$select=id&$top=1`,
          })),
        );
      } catch {
        // Every flag stays unknown.
      }
      for (const [index, group] of groups.entries()) {
        const answer = answers.get(String(index + 1));
        const value = (answer?.body as { value?: unknown } | null | undefined)?.value;
        const hasGroupMembers =
          answer !== undefined && answer.status < 400 && Array.isArray(value)
            ? value.length > 0
            : undefined;
        yield toEntitlement(group, unmanageableReason(connection, group), roleWritable, hasGroupMembers);
      }
    };

    for await (const item of graphPaginate(connection, '/groups', {
      $select: GROUP_SELECT,
      $top: '999',
    })) {
      const group = groupFacts(item);
      if (group === null) continue;
      // Out-of-scope kinds are left out of the catalog. A dynamic group that
      // is otherwise out of scope is kept, marked unmanageable, so the catalog
      // says what it is rather than pretending it is not there. Kinds Graph
      // cannot write (on-premises, Exchange-managed) are kept the same way
      // when in scope.
      if (outOfScope(connection, group) !== undefined && !group.dynamic) continue;
      buffer.push(group);
      if (buffer.length >= GRAPH_BATCH_LIMIT) yield* flush();
    }
    yield* flush();
  },

  // Entra has no organizational units. An empty set from a reachable target
  // is the honest answer, and it is how `httpJson` spells the same thing.
  async *listContainers(): AsyncIterable<{ dn: string }> {},

  // Declared rather than inferred from the empty list above: users live in
  // one flat directory, so the run skips the container check for this target.
  placesAccountsInContainers(): boolean {
    return false;
  },

  async readEntitlementMembers(raw, entitlementDn): Promise<string[]> {
    const connection = resolveEntraConfig(raw);
    const members: string[] = [];
    // `graphPaginate` throws rather than returning what it managed to fetch,
    // which is what makes this all-or-nothing rather than "as much as we got".
    for await (const member of graphPaginate(
      connection,
      `/groups/${encodeURIComponent(entitlementDn)}/members`,
      { $select: 'id', $top: '999' },
    )) {
      const id = asString(member.id);
      if (id !== undefined) members.push(id);
    }
    return members;
  },

  async readBack(raw, anchor): Promise<TargetReadBack> {
    const connection = resolveEntraConfig(raw);
    const response = await graphRequest(connection, {
      method: 'GET',
      path: `/users/${encodeURIComponent(anchor)}`,
      query: { $select: userSelect(connection) },
    });
    if (response.status === 404) {
      return { account: null, entitlementIds: [], enabled: null, complete: true };
    }
    if (response.status >= 400) {
      throw new Error(graphFailureMessage(response.status, response.body));
    }
    const item = (response.body ?? {}) as Record<string, unknown>;
    const enabled = typeof item.accountEnabled === 'boolean' ? item.accountEnabled : null;
    try {
      const groups = await directGroupIds(connection, anchor);
      const account = toRecord(connection, item, groups, undefined);
      return { account, entitlementIds: [...groups].sort(), enabled, complete: enabled !== null };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const account = toRecord(connection, item, undefined, message);
      return { account, entitlementIds: [], enabled, complete: false };
    }
  },

  async searchEntitlements(raw, input): Promise<DiscoveredEntitlement[]> {
    const connection = resolveEntraConfig(raw);
    const query = input.query.trim();
    const top = String(Math.max(1, Math.min(100, input.top ?? 25)));
    if (query === '') return [];

    let response = await graphRequest(connection, {
      method: 'GET',
      path: '/groups',
      query: {
        $search: `"displayName:${query.replace(/"/g, '')}"`,
        $count: 'true',
        $top: top,
        $select: GROUP_SELECT,
      },
      headers: EVENTUAL,
    });
    if (response.status === 400) {
      // Advanced queries can be refused (a tenant on a sovereign cloud, a
      // proxy that strips the header). `startswith` is the ordinary query.
      response = await graphRequest(connection, {
        method: 'GET',
        path: '/groups',
        query: {
          $filter: `startswith(displayName,${odataLiteral(query)})`,
          $top: top,
          $select: GROUP_SELECT,
        },
      });
    }
    if (response.status >= 400) {
      throw new Error(graphFailureMessage(response.status, response.body));
    }
    const value = (response.body as { value?: unknown } | null)?.value;
    if (!Array.isArray(value)) throw new Error('Graph did not answer with a "value" array');
    const roleWritable = await canWriteRoleAssignableGroups(connection);
    const out: DiscoveredEntitlement[] = [];
    for (const item of value) {
      if (item === null || typeof item !== 'object') continue;
      const group = groupFacts(item as Record<string, unknown>);
      if (group === null) continue;
      out.push(toEntitlement(group, unmanageableReason(connection, group), roleWritable));
    }
    return out;
  },

  async write(raw, op: WriteOperation): Promise<WriteResult> {
    const connection = resolveEntraConfig(raw);
    try {
      // `await`, not a bare `return`: a rejected promise returned from inside
      // a try block is not caught by it.
      return await performWrite(connection, op);
    } catch (cause) {
      return thrown(cause);
    }
  },
};

async function performWrite(connection: EntraConnection, op: WriteOperation): Promise<WriteResult> {
      switch (op.op) {
        // Moved exactly as it is created: not at all, there being no containers.
        case 'move_container':
        case 'create_container':
          return {
            ok: false,
            message:
              'Microsoft Entra ID has no organizational units or containers. Nothing to create.',
            failure: 'rejected',
          };

        case 'create_account': {
          // FIRST, look for the object a previous attempt made. A create is
          // the one non-idempotent write, and the marker is what makes a
          // retry safe.
          const marker = markerForAction(connection.correlationField, op.actionId);
          const existing = await findByMarker(connection, marker);
          if ('response' in existing) return failed(existing.response);
          if (existing.anchor !== null) {
            return {
              ok: true,
              message: 'Account already created by this action; adopted it.',
              anchor: existing.anchor,
            };
          }
          const named = principalName(connection, op.correlationKey);
          if ('message' in named) return { ok: false, message: named.message, failure: 'rejected' };
          const local = named.upn.slice(0, named.upn.indexOf('@'));
          const managed = managedBody(connection, op.attributes);
          const response = await graphRequest(connection, {
            method: 'POST',
            path: '/users',
            body: {
              accountEnabled: op.enabled,
              userPrincipalName: named.upn,
              // Graph requires both; the local part is the honest default.
              mailNickname: local.replace(/[^A-Za-z0-9._-]/g, ''),
              displayName: managed.displayName ?? op.attributes.displayName?.[0] ?? local,
              passwordProfile: {
                password: op.initialPassword,
                forceChangePasswordNextSignIn: true,
              },
              ...managed,
              ...markerBody(connection.correlationField, marker),
            },
          });
          if (response.status >= 400) {
            const result = failed(response);
            if (
              response.status === 409 ||
              (response.status === 400 &&
                /userPrincipalName|already exists|ObjectConflict/i.test(graphErrorMessage(response.body)))
            ) {
              const adopted = await findConflictCreate(connection, named.upn, marker);
              if (adopted !== null) {
                return { ok: true, message: 'Account created by this action became visible and was adopted.', anchor: adopted };
              }
              return { ...result, failure: 'conflict', message: `${result.message}: userPrincipalName ${named.upn} is taken` };
            }
            return result;
          }
          const anchor = asString((response.body as { id?: unknown } | null)?.id);
          return {
            ok: true,
            message: 'account created',
            ...(anchor === undefined ? {} : { anchor }),
          };
        }

        case 'update_account': {
          // The intersection of what was asked and what is managed. Never
          // the UPN, never accountEnabled, never the marker: `managedBody`
          // can only name a property in `ENTRA_ATTRIBUTE_MAP`.
          const body = managedBody(connection, op.attributes);
          if (Object.keys(body).length === 0) {
            return { ok: true, message: 'No managed attributes to update.' };
          }
          return patchUser(connection, op.anchor, body, 'account updated');
        }

        case 'enable_account':
          return patchUser(connection, op.anchor, { accountEnabled: true }, 'account enabled');

        case 'disable_account':
          return patchUser(connection, op.anchor, { accountEnabled: false }, 'account disabled');

        case 'archive_account': {
          // The entitlements come off FIRST, and a failure to remove one stops
          // the archive: an archived account still holding what Provision
          // manages is access left in place behind an object nobody looks at.
          for (const groupId of op.entitlementDns) {
            const revoked = await revokeMembership(connection, groupId, op.anchor);
            if (!revoked.ok) return revoked;
          }
          // Then disable. There is no container to move to and nothing is
          // deleted: that is `delete_account`, a separate rung.
          return patchUser(connection, op.anchor, { accountEnabled: false }, 'account archived: managed memberships removed and account disabled');
        }

        case 'delete_account':
          return deleteUser(connection, op.anchor);

        case 'rename_account': {
          const named = principalName(connection, op.correlationKey);
          if ('message' in named) return { ok: false, message: named.message, failure: 'rejected' };
          const local = named.upn.slice(0, named.upn.indexOf('@'));
          return patchUser(
            connection,
            op.anchor,
            { userPrincipalName: named.upn, mailNickname: local.replace(/[^A-Za-z0-9._-]/g, '') },
            'account renamed',
          );
        }

        case 'grant_entitlement':
          return grantMembership(connection, op.entitlementId, op.anchor, new Map());

        case 'revoke_entitlement':
          return revokeMembership(connection, op.entitlementId, op.anchor);
      }
}

function resetFailed(response: GraphResponse): WritebackResult {
  const message = graphFailureMessage(response.status, response.body);
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      failure: 'unauthorized',
      message: `${message}. Grant admin consent for User-PasswordProfile.ReadWrite.All.`,
    };
  }
  if (response.status === 404) {
    return { ok: false, failure: 'not_found', message: 'no account at this anchor' };
  }
  // Graph refuses a weak or recently used password with a 400 whose message
  // names the password. Matched, never returned.
  if (response.status === 400 && /password/i.test(graphErrorMessage(response.body))) {
    return {
      ok: false,
      failure: 'policy',
      message: 'Microsoft Entra ID refused the new password: it does not meet the tenant password policy',
    };
  }
  return { ok: false, failure: 'transient', message };
}

/**
 * `PATCH /users/{id}` with a `passwordProfile`, after a read of
 * `onPremisesSyncEnabled`: Graph refuses a password for a user synced from
 * on-premises AD, whose password arrives through password hash sync instead.
 * That user is `unsupported`, which the caller reports as skipped.
 *
 * Needs `User-PasswordProfile.ReadWrite.All`; `User.ReadWrite.All` alone is
 * refused with 403.
 */
export const entraPasswordReset: TargetPasswordReset<Config> = {
  async resetPassword(raw, input: ResetPasswordInput): Promise<WritebackResult> {
    const connection = resolveEntraConfig(raw);
    const path = `/users/${encodeURIComponent(input.anchor)}`;
    try {
      const current = await graphRequest(connection, {
        method: 'GET',
        path,
        query: { $select: 'id,onPremisesSyncEnabled' },
      });
      if (current.status >= 400) return resetFailed(current);
      if ((current.body as { onPremisesSyncEnabled?: unknown } | null)?.onPremisesSyncEnabled === true) {
        return {
          ok: false,
          failure: 'unsupported',
          message: 'account is synced from on-premises Active Directory',
        };
      }
      const response = await graphRequest(connection, {
        method: 'PATCH',
        path,
        body: {
          passwordProfile: {
            password: input.newPassword,
            forceChangePasswordNextSignIn: input.requireChange,
          },
        },
      });
      if (response.status >= 400) return resetFailed(response);
      return { ok: true, message: 'password set' };
    } catch (cause) {
      const result = thrown(cause);
      return {
        ok: false,
        failure: result.failure === 'unauthorized' ? 'unauthorized' : 'transient',
        message: result.message,
      };
    }
  },
};
