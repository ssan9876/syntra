import type {
  ConnectionResult,
  DiscoveredEntitlement,
  SchemaDescriptor,
  SourceRecord,
  TargetConnector,
  WriteFailure,
  WriteOperation,
  WriteResult,
} from '../types.js';
import { provenanceActionId, withProvenanceMarker } from '../ad/provenance.js';
import { scim2TargetConfigSchema, type ResolvedScim2TargetConfig, type Scim2TargetConfig } from './config.js';
import {
  scimFilterString,
  scimPaginate,
  scimRequest,
  ScimMalformedBodyError,
  ScimStatusError,
  type ScimResponse,
} from './client.js';
import { retryAfterMs } from '../http/client.js';
import { REDACTED, scrubText } from '../observability/redact.js';

/**
 * The stored config plus the credential, under either name.
 *
 * Core hands every target connector its vault value as `bindPassword`
 * (`targetWithCredential`), exactly as it does for Entra's client secret.
 * This connector used to read only `bearerToken`, so through a real run the
 * token was dropped and every request went out as `Bearer undefined`: a SCIM
 * target could be certified directly and never used through Provision.
 */
type Config = Scim2TargetConfig & { bearerToken?: string; bindPassword?: string };
type Resolved = ResolvedScim2TargetConfig & { bearerToken: string };

function normalise(config: Config): Resolved {
  const { bearerToken, bindPassword, ...rest } = config;
  const token = bearerToken ?? bindPassword;
  if (token === undefined || token === '') {
    throw new Error('No SCIM bearer token is set.');
  }
  return { ...scim2TargetConfigSchema.parse(rest), bearerToken: token };
}

interface ScimUserResource {
  id: string;
  userName: string;
  externalId?: string | null;
  active?: boolean;
  name?: { givenName?: string; familyName?: string };
  emails?: { value: string }[];
  title?: string;
}

interface ScimGroupResource {
  id: string;
  displayName: string;
  members?: { value: string }[];
}

function attributesToScim(attributes: Record<string, string[]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const name: Record<string, string> = {};
  for (const [key, values] of Object.entries(attributes)) {
    const value = values[0];
    if (value === undefined) continue;
    if (key === 'name.givenName') {
      name.givenName = value;
      continue;
    }
    if (key === 'name.familyName') {
      name.familyName = value;
      continue;
    }
    if (key === 'emails') {
      out.emails = [{ value, primary: true }];
      continue;
    }
    out[key] = value;
  }
  if (Object.keys(name).length > 0) out.name = name;
  return out;
}

function attributesToPatchOps(
  attributes: Record<string, string[]>,
): { op: 'replace'; path: string; value: unknown }[] {
  const scim = attributesToScim(attributes);
  return Object.entries(scim).map(([path, value]) => ({ op: 'replace' as const, path, value }));
}

/** The longest server message a failure surfaces, after redaction. */
const MESSAGE_MAX = 300;

/**
 * Text from the server or a thrown error, safe to show: the values this
 * request carried (the bearer token, an initial password) removed by literal
 * match, then scrubbed by shape. A server's `detail` can quote back the body
 * it was sent.
 */
function scrubbed(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    // Four characters or more: a shorter "secret" would redact ordinary words.
    if (secret !== undefined && secret.length >= 4) out = out.split(secret).join(REDACTED);
  }
  return scrubText(out, MESSAGE_MAX);
}

function classifyFailure(status: number): WriteFailure {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'throttled';
  if (status >= 500) return 'transient';
  return 'rejected';
}

/** An error answer as a `WriteResult`, with `Retry-After` on a throttle. */
function failed(result: ScimResponse, secrets: readonly (string | undefined)[]): WriteResult {
  const failure = classifyFailure(result.status);
  const detail = (result.json as { detail?: unknown } | null)?.detail;
  const base = `the server answered HTTP ${result.status}`;
  const after = retryAfterMs(result.headers);
  return {
    ok: false,
    message: typeof detail === 'string' && detail.trim() !== '' ? `${base}: ${scrubbed(detail, secrets)}` : base,
    failure,
    ...(failure === 'throttled' && after !== undefined ? { retryAfterMs: after } : {}),
  };
}

/** `/Users/{id}`, with the id encoded as one path segment. */
const resourcePath = (collection: string, id: string): string => `${collection}/${encodeURIComponent(id)}`;

async function findCreateCollision(
  config: Resolved,
  correlationKey: string,
): Promise<ScimUserResource | undefined> {
  const wanted = correlationKey.toLocaleLowerCase();
  const matches = (resource: unknown): resource is ScimUserResource => {
    const userName = (resource as ScimUserResource | null)?.userName;
    return typeof userName === 'string' && userName.toLocaleLowerCase() === wanted;
  };
  // A filter first: one request instead of the whole collection per create.
  const filter = encodeURIComponent(`userName eq ${scimFilterString(correlationKey)}`);
  try {
    for await (const resource of scimPaginate(
      config,
      `${config.userResourcePath}?filter=${filter}`,
      'checking a create retry',
    )) {
      if (matches(resource)) return resource;
    }
    return undefined;
  } catch (cause) {
    // 400 (RFC 7644 `invalidFilter`) or 501: a server without filter support.
    if (!(cause instanceof ScimStatusError) || (cause.status !== 400 && cause.status !== 501)) throw cause;
  }
  for await (const resource of scimPaginate(config, config.userResourcePath, 'checking a create retry')) {
    if (matches(resource)) return resource;
  }
  return undefined;
}

async function patchUser(
  config: Resolved,
  anchor: string,
  operations: { op: string; path?: string; value?: unknown }[],
): Promise<WriteResult> {
  const result = await scimRequest(
    config,
    'PATCH',
    resourcePath(config.userResourcePath, anchor),
    { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: operations },
  );
  if (result.status === 404) return { ok: false, message: 'no such account', failure: 'not_found' };
  if (result.status >= 400) return failed(result, [config.bearerToken]);
  return { ok: true, message: 'updated' };
}

async function patchGroupMembers(
  config: Resolved,
  groupId: string,
  op: 'add' | 'remove',
  memberId: string,
): Promise<WriteResult> {
  const operation =
    op === 'add'
      ? { op: 'add' as const, path: 'members', value: [{ value: memberId }] }
      : { op: 'remove' as const, path: `members[value eq ${scimFilterString(memberId)}]` };
  const result = await scimRequest(
    config,
    'PATCH',
    resourcePath(config.groupResourcePath, groupId),
    { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [operation] },
  );
  if (result.status === 404) return { ok: false, message: 'no such group', failure: 'not_found' };
  if (result.status >= 400) return failed(result, [config.bearerToken]);
  return { ok: true, message: op === 'add' ? 'granted' : 'revoked' };
}

/**
 * A SCIM 2.0 (RFC 7644) target connector — the same standard HelloID itself
 * relies on for most of its integration count. Talks to `Users`/`Groups`
 * collections over bearer-authenticated HTTPS, through `guardedFetch` so the
 * same SSRF protection every other outbound-fetching connector gets applies
 * here too.
 *
 * `archive_account` never issues `DELETE /Users/{id}` — it disables and strips
 * the managed group memberships, mirroring the Active Directory connector's
 * no-delete rule (spec §9, §15) exactly.
 */
export const scimTargetConnector: TargetConnector<Config> = {
  async test(rawConfig): Promise<ConnectionResult> {
    const config = normalise(rawConfig);
    try {
      const usersResult = await scimRequest(
        config,
        'GET',
        `${config.userResourcePath}?startIndex=1&count=1`,
      );
      if (usersResult.status === 401 || usersResult.status === 403) {
        return { ok: false, message: `Bearer token refused (HTTP ${usersResult.status}).` };
      }
      if (usersResult.status >= 400) {
        return { ok: false, message: `${config.userResourcePath} answered HTTP ${usersResult.status}` };
      }
      const groupsResult = await scimRequest(
        config,
        'GET',
        `${config.groupResourcePath}?startIndex=1&count=1`,
      );
      return {
        ok: groupsResult.status < 400,
        message:
          groupsResult.status < 400
            ? 'Connected; users and groups are readable.'
            : `${config.groupResourcePath} answered HTTP ${groupsResult.status}`,
      };
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
  },

  async discoverSchema(rawConfig): Promise<SchemaDescriptor> {
    const config = normalise(rawConfig);
    // RFC 7643 §7 defines a `/Schemas` endpoint, but it is optional and many
    // real deployments do not implement it. Rather than fail discovery
    // outright on a server that omits it, this reports the fixed core-schema
    // attribute set every SCIM 2.0 User/Group resource is required to carry.
    const result = await scimRequest(config, 'GET', '/Schemas');
    if (result.status < 400 && Array.isArray((result.json as { Resources?: unknown[] } | null)?.Resources)) {
      const resources = (result.json as { Resources: { attributes?: { name: string }[] }[] }).Resources;
      const attributes = resources.flatMap((r) => (r.attributes ?? []).map((a) => a.name));
      return { objectClasses: ['User', 'Group'], attributes: [...new Set(attributes)] };
    }
    return {
      objectClasses: ['User', 'Group'],
      attributes: ['userName', 'externalId', 'active', 'name.givenName', 'name.familyName', 'emails', 'title'],
    };
  },

  async *read(rawConfig): AsyncIterable<SourceRecord> {
    const config = normalise(rawConfig);
    for await (const item of scimPaginate(config, config.userResourcePath, 'reading')) {
      const resource = item as ScimUserResource;
      yield {
        anchor: resource.id,
        objectType: 'user' as const,
        // SCIM has no distinguished-name concept; `id` is the address, so it
        // is the honest value here rather than a placeholder.
        dn: resource.id,
        attributes: {
          userName: [resource.userName],
          ...(resource.externalId ? { externalId: [resource.externalId] } : {}),
          active: [String(resource.active ?? true)],
          ...(resource.name?.givenName ? { 'name.givenName': [resource.name.givenName] } : {}),
          ...(resource.name?.familyName ? { 'name.familyName': [resource.name.familyName] } : {}),
          ...(resource.emails?.[0]?.value ? { emails: [resource.emails[0].value] } : {}),
          ...(resource.title ? { title: [resource.title] } : {}),
        },
      };
    }
  },

  async write(rawConfig, op: WriteOperation): Promise<WriteResult> {
    const config = normalise(rawConfig);
    try {
      switch (op.op) {
        case 'create_account': {
          const existing = await findCreateCollision(config, op.correlationKey);
          if (existing) {
            if (provenanceActionId(existing.externalId ?? '') === op.actionId) {
              return {
                ok: true,
                message: 'adopted the account this action already created',
                anchor: existing.id,
              };
            }
            return {
              ok: false,
              message: `Account ${op.correlationKey} already exists and was not created by Syntra.`,
              failure: 'conflict',
            };
          }
          const body: Record<string, unknown> = {
            schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
            userName: op.correlationKey,
            // RFC 7643 §3.1's `externalId`: the field the spec designates for a
            // provisioning client's own correlation marker, so SCIM needs no
            // `provenanceAttribute`-style configuration the way Active
            // Directory does.
            externalId: withProvenanceMarker(undefined, op.actionId),
            active: op.enabled,
            password: op.initialPassword,
            ...attributesToScim(op.attributes),
          };
          const result = await scimRequest(config, 'POST', config.userResourcePath, body);
          if (result.status >= 400) return failed(result, [config.bearerToken, op.initialPassword]);
          const created = result.json as { id: string };
          return { ok: true, message: 'created', anchor: created.id };
        }
        case 'update_account':
          return await patchUser(config, op.anchor, attributesToPatchOps(op.attributes));
        case 'enable_account':
        case 'disable_account':
          return await patchUser(config, op.anchor, [
            { op: 'replace', path: 'active', value: op.op === 'enable_account' },
          ]);
        case 'rename_account':
          return await patchUser(config, op.anchor, [
            { op: 'replace', path: 'userName', value: op.correlationKey },
          ]);
        case 'archive_account': {
          const disabled = await patchUser(config, op.anchor, [
            { op: 'replace', path: 'active', value: false },
          ]);
          if (!disabled.ok) return disabled;
          for (const groupId of op.entitlementDns) {
            const revoked = await patchGroupMembers(config, groupId, 'remove', op.anchor);
            if (!revoked.ok && revoked.failure !== 'not_found') return revoked;
          }
          return { ok: true, message: 'archived' };
        }
        // Moved exactly as it is created: not at all, there being no containers.
        case 'move_container':
        case 'create_container':
          // SCIM has no container concept at all -- there is no resource type
          // to create and no DN to create it at. Refused explicitly rather
          // than left to the exhaustiveness throw, so the message says why
          // instead of reading like an unimplemented case somebody forgot.
          return {
            ok: false,
            message:
              'This target has no containers. Nothing to create.',
            failure: 'rejected',
          };
        case 'delete_account':
          // Refused before any request: SCIM targets do not delete.
          return {
            ok: false,
            message: 'Not deleted: SCIM targets do not delete accounts.',
            failure: 'rejected',
          };
        case 'grant_entitlement':
          return await patchGroupMembers(config, op.entitlementId, 'add', op.anchor);
        case 'revoke_entitlement':
          return await patchGroupMembers(config, op.entitlementId, 'remove', op.anchor);
        default:
          op satisfies never;
          throw new Error(`unsupported operation for the SCIM connector: ${(op as { op: string }).op}`);
      }
    } catch (cause) {
      if (cause instanceof ScimMalformedBodyError) {
        return { ok: false, message: cause.message, failure: classifyFailure(cause.status) };
      }
      const secrets = [config.bearerToken, op.op === 'create_account' ? op.initialPassword : undefined];
      return {
        ok: false,
        message: scrubbed(cause instanceof Error ? cause.message : String(cause), secrets),
        failure: 'transient',
      };
    }
  },

  async *listEntitlements(rawConfig): AsyncIterable<DiscoveredEntitlement> {
    const config = normalise(rawConfig);
    for await (const item of scimPaginate(config, config.groupResourcePath, 'listing entitlements')) {
      const resource = item as ScimGroupResource;
      yield {
        externalId: resource.id,
        dn: resource.id,
        type: 'group' as const,
        displayName: resource.displayName,
      };
    }
  },

  // An async generator that yields nothing, which is the honest
  // implementation: the interface hands back an async iterable and SCIM has
  // no containers to put in it.
  // eslint-disable-next-line require-yield
  async *listContainers(): AsyncIterable<{ dn: string }> {
    // SCIM has no organizational-unit concept: there is nowhere for an
    // account to be placed other than the flat `Users` collection.
    return;
  },

  // The flat `Users` collection, declared: the run skips the container check.
  placesAccountsInContainers(): boolean {
    return false;
  },

  async readEntitlementMembers(rawConfig, entitlementDn): Promise<string[]> {
    const config = normalise(rawConfig);
    const result = await scimRequest(config, 'GET', resourcePath(config.groupResourcePath, entitlementDn));
    if (result.status >= 400) {
      throw new Error(`${config.groupResourcePath} answered HTTP ${result.status} while reading membership`);
    }
    const group = result.json as ScimGroupResource;
    return (group.members ?? []).map((m) => m.value);
  },
};
