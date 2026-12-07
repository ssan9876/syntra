import { createHash } from 'node:crypto';

export const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
export const SCIM_LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
export const SCIM_ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
export const SCIM_PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
export const SCIM_BULK_REQUEST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:BulkRequest';
export const SCIM_BULK_RESPONSE_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:BulkResponse';

/**
 * A refusal a SCIM client can read.
 *
 * `scimType` is the machine-readable half and is what an IdP's provisioning
 * log shows an administrator. `status` is carried as a number here and
 * serialised as a STRING on the wire, which the RFC requires and clients check
 * — a numeric status is the kind of thing that works against one client and
 * fails against another for reasons nobody enjoys finding.
 */
export class ScimError extends Error {
  constructor(
    readonly status: number,
    readonly scimType: string | null,
    readonly detail: string,
  ) {
    super(detail);
    this.name = 'ScimError';
  }
}

export interface ScimUserInput {
  userName: string;
  externalId: string | null;
  email: string | null;
  displayName: string;
  active: boolean;
  givenName: string | null;
  familyName: string | null;
}

interface ScimEmail {
  value?: unknown;
  primary?: unknown;
}

/**
 * The primary address, or the first one.
 *
 * Okta sends a single address with no `primary` flag; Entra sends several with
 * one flagged. A reader that required the flag would take no address at all
 * from one of them, and an account with no email is an account nothing can
 * reach.
 */
export function pickScimEmail(emails: unknown): string | null {
  if (!Array.isArray(emails) || emails.length === 0) return null;
  const entries = emails as ScimEmail[];
  const primary = entries.find(
    (entry) => entry.primary === true && typeof entry.value === 'string',
  );
  if (primary) return primary.value as string;
  const first = entries.find((entry) => typeof entry.value === 'string');
  return first ? (first.value as string) : null;
}

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/**
 * A SCIM User payload, read into the fields Syntra keeps.
 *
 * **A `password` attribute is dropped here**, in the parser, so that no route
 * can forget to. SCIM allows one; Syntra's password rules — the tenant floor,
 * ageing, renewal, write-back — live in `authorize()` and the password
 * services, and a provisioning protocol is not the place to route around them.
 * `ServiceProviderConfig` advertises `changePassword: false` to say so before
 * a client tries.
 */
export function parseScimUser(body: unknown): ScimUserInput {
  if (typeof body !== 'object' || body === null) {
    throw new ScimError(400, 'invalidValue', 'The request body is not an object');
  }
  const source = body as Record<string, unknown>;

  const userName = asString(source.userName);
  if (userName === null) {
    throw new ScimError(400, 'invalidValue', 'userName is required');
  }

  const name = (source.name ?? {}) as Record<string, unknown>;
  const givenName = asString(name.givenName);
  const familyName = asString(name.familyName);

  // `displayName` when the client sends one, otherwise built from the parts.
  // An account with no readable name is one an administrator cannot pick out
  // of a list, so `userName` is the last resort rather than an empty string.
  const displayName =
    asString(source.displayName) ??
    ([givenName, familyName].filter((part) => part !== null).join(' ') || null) ??
    userName;

  return {
    userName,
    externalId: asString(source.externalId),
    email: pickScimEmail(source.emails),
    displayName,
    // A POST that says nothing about `active` is a POST creating an active
    // user. Defaulting to false would silently provision accounts nobody can
    // use, and the IdP would report success.
    active: source.active === undefined ? true : source.active !== false,
    givenName,
    familyName,
  };
}

export interface ScimUserRow {
  id: string;
  login: string;
  email: string;
  displayName: string;
  status: string;
  sourceAnchor: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * A weak ETag over what a client can see of a resource.
 *
 * A DIGEST OF THE REPRESENTATION, not a counter or a timestamp. A group has
 * no row of its own that changes when a member is added, and an account's
 * `updatedAt` moves for writes a SCIM client cannot observe. The digest
 * changes exactly when the resource a client would read changes, whoever
 * changed it -- this client, another one, or an administrator in the console.
 *
 * Weak (`W/`), as RFC 7644 §3.14 has it: equal versions mean equivalent
 * resources, not identical bytes.
 */
function versionOf(parts: unknown): string {
  const digest = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
  return `W/"${digest}"`;
}

export function scimUserVersion(user: ScimUserRow): string {
  return versionOf([
    user.id,
    user.login,
    user.email,
    user.displayName,
    user.status,
    user.sourceAnchor,
  ]);
}

export function scimGroupVersion(
  group: ScimGroupRow,
  members: { id: string; displayName: string }[],
): string {
  return versionOf([
    group.id,
    group.name,
    group.sourceAnchor,
    members
      .map((member) => `${member.id} ${member.displayName}`)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
}

/** The opaque part of an entity tag, without `W/` or quotes; null if malformed. */
function opaqueTag(tag: string): string | null {
  const match = /^(?:W\/)?"([^"]*)"$/.exec(tag.trim());
  return match === null ? null : match[1]!;
}

/**
 * Whether an `If-Match` or `If-None-Match` header names `version`.
 *
 * WEAK comparison for both. SCIM's versions are weak tags and its clients
 * echo `meta.version` back in `If-Match`; the strong comparison HTTP
 * prescribes for `If-Match` would make every conditional write fail. `*`
 * matches any resource that exists, and the caller has already established
 * that this one does.
 */
export function scimVersionMatches(header: string, version: string): boolean {
  const current = opaqueTag(version);
  return header.split(',').some((candidate) => {
    const tag = candidate.trim();
    if (tag === '*') return true;
    const opaque = opaqueTag(tag);
    return opaque !== null && opaque === current;
  });
}

export function toScimUser(user: ScimUserRow, baseUrl: string): Record<string, unknown> {
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: user.id,
    ...(user.sourceAnchor === null ? {} : { externalId: user.sourceAnchor }),
    userName: user.login,
    displayName: user.displayName,
    active: user.status === 'active',
    // The one address Syntra keeps, reported as the primary work address:
    // that is the value Entra and Okta map to, and what `emails[type eq
    // "work"].value` in a filter or a PATCH path refers to.
    emails: user.email === '' ? [] : [{ value: user.email, type: 'work', primary: true }],
    meta: {
      resourceType: 'User',
      created: user.createdAt.toISOString(),
      lastModified: user.updatedAt.toISOString(),
      location: `${baseUrl}/Users/${user.id}`,
      version: scimUserVersion(user),
    },
  };
}

export interface ScimGroupRow {
  id: string;
  name: string;
  status: string;
  sourceAnchor: string | null;
}

export function toScimGroup(
  group: ScimGroupRow,
  members: { id: string; displayName: string }[],
  baseUrl: string,
): Record<string, unknown> {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: group.id,
    ...(group.sourceAnchor === null ? {} : { externalId: group.sourceAnchor }),
    displayName: group.name,
    members: members.map((member) => ({
      value: member.id,
      display: member.displayName,
      type: 'User',
      $ref: `${baseUrl}/Users/${member.id}`,
    })),
    meta: {
      resourceType: 'Group',
      location: `${baseUrl}/Groups/${group.id}`,
      version: scimGroupVersion(group, members),
    },
  };
}

/**
 * `attributes` and `excludedAttributes` (RFC 7644 §3.9), for top-level
 * attributes. `schemas`, `id` and `meta` are always returned. Entra asks for
 * `excludedAttributes=members` when it only needs a group's name.
 */
export function projectScimResource(
  resource: Record<string, unknown>,
  attributes: string | undefined,
  excludedAttributes: string | undefined,
): Record<string, unknown> {
  const names = (list: string | undefined) =>
    new Set(
      (list ?? '')
        .split(',')
        // `urn:...:User:userName` and `name.givenName` both select by the
        // top-level attribute.
        .map((name) => name.trim().replace(/^urn:.*:/i, '').split('.')[0]!.toLowerCase())
        .filter((name) => name !== ''),
    );
  const wanted = names(attributes);
  const excluded = names(excludedAttributes);
  if (wanted.size === 0 && excluded.size === 0) return resource;

  const always = new Set(['schemas', 'id', 'meta']);
  return Object.fromEntries(
    Object.entries(resource).filter(([key]) => {
      const name = key.toLowerCase();
      if (always.has(name)) return true;
      return wanted.size > 0 ? wanted.has(name) : !excluded.has(name);
    }),
  );
}

/**
 * A list response.
 *
 * `startIndex` is 1-BASED, which the RFC says and which everybody gets wrong
 * once. `totalResults` is the whole matching set and not the page, which is
 * how a client knows to ask for another one.
 */
export function toScimList(
  resources: unknown[],
  total: number,
  startIndex: number,
): Record<string, unknown> {
  return {
    schemas: [SCIM_LIST_SCHEMA],
    totalResults: total,
    itemsPerPage: resources.length,
    startIndex,
    Resources: resources,
  };
}
