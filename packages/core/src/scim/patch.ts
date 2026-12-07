import { parseScimPath, type ScimFilterNode, type ScimPath } from './filter.js';
import { SCIM_GROUP_SCHEMA, SCIM_USER_SCHEMA, ScimError, pickScimEmail } from './resource.js';

export type ScimPatchOperation =
  | { kind: 'setActive'; value: boolean }
  | { kind: 'setUserName'; value: string }
  | { kind: 'setDisplayName'; value: string }
  | { kind: 'setExternalId'; value: string }
  | { kind: 'setEmail'; value: string }
  /** `remove` of the address: the account keeps none. */
  | { kind: 'clearEmail' }
  | { kind: 'addMembers'; ids: string[] }
  | { kind: 'removeMembers'; ids: string[] }
  /** `replace` of members: exactly these, and nobody else. */
  | { kind: 'replaceMembers'; ids: string[] }
  /** `remove` with no ids: every member goes. */
  | { kind: 'clearMembers' }
  /**
   * An attribute that is accepted and not stored: `password`, `name.*` after
   * the account exists, and the read-only `id`, `schemas` and `meta` an IdP
   * echoes back inside a path-less value. The list is short and published in
   * `/Schemas`; anything outside it is still refused.
   */
  | { kind: 'ignored'; attribute: string };

interface RawOperation {
  op?: unknown;
  path?: unknown;
  value?: unknown;
}

type Op = 'add' | 'replace' | 'remove';

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/** `members` values are `{ value: id }`, sometimes with a `$ref` beside them. */
function memberIds(value: unknown): string[] {
  const entries = Array.isArray(value) ? value : [value];
  const ids: string[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      ids.push(entry);
      continue;
    }
    if (typeof entry === 'object' && entry !== null) {
      const id = asString((entry as Record<string, unknown>).value);
      if (id !== null) ids.push(id);
    }
  }
  return ids;
}

/**
 * Reads a `PatchOp` body into operations this server can carry out.
 *
 * TWO SHAPES, and the second one is why this function exists rather than a
 * switch inside a route.
 *
 * The RFC's form names a path:
 *
 *     { op: "replace", path: "active", value: false }
 *
 * Entra and Okta also send the pathless form, with an object value whose keys
 * are attribute names or whole paths:
 *
 *     { op: "replace", value: { active: false } }
 *     { op: "Replace", value: { "name.givenName": "Ada", "emails[type eq \"work\"].value": "ada@acme.test" } }
 *
 * A server that implements only the first accepts the second, finds no path it
 * recognises, and — if it is careless — answers 200 having changed nothing.
 * The IdP records a successful deprovision and the account stays live. Both
 * shapes are read here, and an operation this server cannot carry out is a
 * refusal rather than a quiet success.
 */
export function interpretPatch(body: unknown): ScimPatchOperation[] {
  if (typeof body !== 'object' || body === null) {
    throw new ScimError(400, 'invalidValue', 'The request body is not an object');
  }

  const operations = (body as Record<string, unknown>).Operations;
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new ScimError(400, 'invalidValue', 'Operations must be a non-empty array');
  }

  const result: ScimPatchOperation[] = [];
  for (const raw of operations as RawOperation[]) {
    if (typeof raw !== 'object' || raw === null) {
      throw new ScimError(400, 'invalidSyntax', 'Each operation must be an object');
    }
    // Lower-cased: Entra writes `Add`, `Replace` and `Remove`.
    const op = (asString(raw.op) ?? '').toLowerCase();
    if (op !== 'add' && op !== 'replace' && op !== 'remove') {
      throw new ScimError(400, 'invalidSyntax', `Unsupported op: ${String(raw.op)}`);
    }

    const path = asString(raw.path);

    if (path === null) {
      // RFC 7644 §3.5.2.2: a remove names what it removes.
      if (op === 'remove') {
        throw new ScimError(400, 'noTarget', 'A remove operation needs a path');
      }
      // The pathless form. The value is an object naming the attributes.
      if (typeof raw.value !== 'object' || raw.value === null || Array.isArray(raw.value)) {
        throw new ScimError(400, 'invalidSyntax', 'A patch without a path needs an object value');
      }
      for (const [attribute, value] of Object.entries(raw.value as Record<string, unknown>)) {
        result.push(operationFor(parseScimPath(attribute), value, op, true));
      }
      continue;
    }

    result.push(operationFor(parseScimPath(path), raw.value, op, false));
  }

  return result;
}

/**
 * A boolean, or the strings `"true"` and `"false"` in any case -- Entra sends
 * `"False"`. Nothing else: reading `0` or `null` or `{}` as either side of the
 * switch deactivates somebody by accident or leaves somebody live by accident,
 * and the client that sent it should hear about it instead.
 */
function activeValue(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true') return true;
    if (text === 'false') return false;
  }
  throw new ScimError(400, 'invalidValue', 'active must be true or false');
}

/**
 * The ids a members filter names: `value eq "a"`, or several joined by `or`.
 * Any other filter is refused, because "remove the members matching X" for an
 * X this server cannot evaluate must not remove somebody else.
 */
function idsOfMemberFilter(node: ScimFilterNode, path: string): string[] {
  if (node.kind === 'or') {
    return [...idsOfMemberFilter(node.left, path), ...idsOfMemberFilter(node.right, path)];
  }
  if (
    node.kind === 'compare' &&
    node.op === 'eq' &&
    node.path.attribute.toLowerCase() === 'value' &&
    node.path.sub === null &&
    node.path.filter === null
  ) {
    const id = asString(node.value);
    if (id === null) throw new ScimError(400, 'invalidValue', 'The members filter names no member');
    return [id];
  }
  throw new ScimError(400, 'invalidFilter', `Unsupported members filter: ${path}`);
}

/**
 * Whether an emails filter selects the one address Syntra keeps, which it
 * reports as `type: "work", primary: true`.
 */
function selectsStoredEmail(node: ScimFilterNode): boolean {
  if (node.kind === 'and') return selectsStoredEmail(node.left) && selectsStoredEmail(node.right);
  if (node.kind !== 'compare' || node.op !== 'eq') return false;
  if (node.path.sub !== null || node.path.filter !== null) return false;
  const name = node.path.attribute.toLowerCase();
  if (name === 'type') return typeof node.value === 'string' && node.value.toLowerCase() === 'work';
  if (name === 'primary') {
    return node.value === true || (typeof node.value === 'string' && node.value.toLowerCase() === 'true');
  }
  return false;
}

/** An address from a string, an `{ value }` object, or an `emails` array. */
function emailValue(value: unknown): string | null {
  if (typeof value === 'string') return asString(value);
  if (Array.isArray(value)) return asString(pickScimEmail(value));
  if (typeof value === 'object' && value !== null) {
    return asString((value as Record<string, unknown>).value);
  }
  return null;
}

const CORE_SCHEMAS = [SCIM_USER_SCHEMA.toLowerCase(), SCIM_GROUP_SCHEMA.toLowerCase()];

function show(path: ScimPath): string {
  return `${path.attribute}${path.filter === null ? '' : '[...]'}${path.sub === null ? '' : `.${path.sub}`}`;
}

function operationFor(path: ScimPath, value: unknown, op: Op, pathless: boolean): ScimPatchOperation {
  const shown = show(path);

  // `urn:ietf:params:scim:schemas:core:2.0:User:userName` is `userName`. Any
  // other schema -- the enterprise extension above all -- is not stored.
  if (path.schema !== null && !CORE_SCHEMAS.includes(path.schema.toLowerCase())) {
    throw new ScimError(400, 'invalidPath', `Cannot patch '${path.schema}:${shown}'`);
  }

  // Case-insensitive: SCIM attribute names are, and a client sending
  // `Active` is not making a mistake.
  const attribute = path.attribute.toLowerCase();
  const sub = path.sub === null ? null : path.sub.toLowerCase();

  if (attribute === 'members') {
    if (path.filter !== null) {
      // `members[value eq "id"]`: the RFC 7644 §3.5.2.2 form for removing one
      // member, which Entra and Okta send.
      const ids = idsOfMemberFilter(path.filter, shown);
      if (op !== 'remove' || sub !== null) {
        throw new ScimError(400, 'invalidPath', `A members filter can only be removed: ${shown}`);
      }
      return { kind: 'removeMembers', ids };
    }
    if (sub !== null) throw new ScimError(400, 'invalidPath', `Cannot patch '${shown}'`);
    if (op === 'remove') {
      // Entra's own form: a `remove` of `members` carrying the ids as a value.
      const ids = memberIds(value);
      // `remove` with no value at all means every member, per the RFC.
      return ids.length === 0 ? { kind: 'clearMembers' } : { kind: 'removeMembers', ids };
    }
    const ids = memberIds(value ?? []);
    // `replace` is a whole-set assignment (Okta pushes memberships this way);
    // `add` leaves the members already there.
    return op === 'replace' ? { kind: 'replaceMembers', ids } : { kind: 'addMembers', ids };
  }

  if (attribute === 'emails') {
    if (path.filter !== null && !selectsStoredEmail(path.filter)) {
      throw new ScimError(
        400,
        'invalidPath',
        `Cannot patch '${shown}'. One address is stored, as emails[type eq "work"].`,
      );
    }
    if (sub !== null && sub !== 'value') {
      throw new ScimError(400, 'invalidPath', `Cannot patch '${shown}'`);
    }
    if (op === 'remove') return { kind: 'clearEmail' };
    const next = emailValue(value);
    if (next === null) throw new ScimError(400, 'invalidValue', 'No email address in the patch');
    return { kind: 'setEmail', value: next };
  }

  if (path.filter !== null) throw new ScimError(400, 'invalidPath', `Cannot patch '${shown}'`);

  // Accepted and not stored. Names are read once, when the account is
  // created; a password never is.
  if (attribute === 'name' || attribute === 'password') {
    return { kind: 'ignored', attribute: shown };
  }
  if (attribute === 'id' || attribute === 'schemas' || attribute === 'meta') {
    // Okta renames a group with `{ op: "replace", value: { id, displayName } }`.
    // Inside a path-less value these are an echo; named as the target of an
    // operation they are an attempt to write a read-only attribute.
    if (pathless) return { kind: 'ignored', attribute: shown };
    throw new ScimError(400, 'mutability', `'${shown}' is read-only`);
  }

  if (sub !== null) throw new ScimError(400, 'invalidPath', `Cannot patch '${shown}'`);

  switch (attribute) {
    case 'active':
      // `remove` carries no value. Read through the same comparison as a
      // replace, "no value" is "not false" is active, and a client that meant
      // "take this attribute away" has just reactivated the account it was
      // deprovisioning. There is no reading of `remove active` that is safe
      // to act on, so it is refused.
      if (op === 'remove') {
        throw new ScimError(
          400,
          'invalidPath',
          "'active' cannot be removed; replace it with false to deactivate",
        );
      }
      return { kind: 'setActive', value: activeValue(value) };
    case 'username': {
      const next = asString(value);
      if (op === 'remove' || next === null) {
        throw new ScimError(400, 'invalidValue', 'userName cannot be empty');
      }
      return { kind: 'setUserName', value: next };
    }
    case 'displayname': {
      const next = asString(value);
      if (op === 'remove' || next === null) {
        throw new ScimError(400, 'invalidValue', 'displayName cannot be empty');
      }
      return { kind: 'setDisplayName', value: next };
    }
    case 'externalid': {
      // The anchor the IdP finds this resource by. It can be set and changed;
      // removing it would orphan the resource from the client removing it.
      const next = asString(value);
      if (op === 'remove' || next === null) {
        throw new ScimError(400, 'invalidValue', 'externalId cannot be empty');
      }
      return { kind: 'setExternalId', value: next };
    }
    default:
      // NOT a silent success. A patch that reports 200 and changes nothing is
      // the failure that takes days to find, because the IdP believes it
      // landed and stops retrying.
      throw new ScimError(400, 'invalidPath', `Cannot patch '${shown}'`);
  }
}
