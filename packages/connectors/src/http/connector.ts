import {
  completeReadBack,
  observedEnabled,
  readBackByEnumeration,
  type AccountPreview,
  type DiscoveredEntitlement,
  type SchemaDescriptor,
  type SourceRecord,
  type TargetConnector,
  type TargetReadBack,
  type WriteOperation,
  type WriteResult,
} from '../types.js';
import {
  bodyFailure,
  errorFailure,
  firstPageQuery,
  FormBodyError,
  httpRequest,
  pageItems,
  paginate,
  readPath,
  readRequest,
  retryAfterMs,
  TokenRequestError,
} from './client.js';
import {
  httpTargetConfigSchema,
  lookupReferences,
  type FieldEquals,
  type HttpTargetConfig,
  type LookupSpec,
  type ResolvedHttpConnectorDocument,
  type ResolvedHttpTargetConfig,
  type WriteSpec,
} from './document.js';
import { MISSING, renderBody, renderParams, renderPath, type TemplateVars } from './template.js';
import { thrownWriteResult } from '../safe-write.js';

// Every target connector is handed its vault value as `bindPassword` by core.
// HTTP targets do not bind to a directory, but keeping the shared input name
// here is essential: treating it as a connector-private `credential` field
// meant OAuth serialised `undefined` as the client_secret.
type Config = HttpTargetConfig & { bindPassword: string };
type Resolved = ResolvedHttpTargetConfig & { credential: string };

function normalise(config: Config): Resolved {
  const { bindPassword, ...rest } = config;
  return { ...httpTargetConfigSchema.parse(rest), credential: bindPassword };
}

/** A JSON scalar as the single-valued attribute string Syntra stores. */
function asValues(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    const flat = value.filter((v) => v !== null && typeof v !== 'object').map(String);
    return flat.length > 0 ? flat : undefined;
  }
  if (typeof value === 'object') return undefined;
  return [String(value)];
}

/**
 * One item from the target's collection, as a `SourceRecord`.
 *
 * Returns null when the item has no anchor. That is not a tolerable record: an
 * anchor is the identity, and a record without one cannot be correlated,
 * cannot be diffed and cannot be written back to — it would look like a new
 * account on every single run. Skipped and counted rather than invented.
 */
function toRecord(
  document: ResolvedHttpConnectorDocument,
  item: unknown,
): SourceRecord | null {
  const anchor = asValues(readPath(item, document.account.anchorAt))?.[0];
  if (anchor === undefined) return null;

  const attributes: Record<string, string[]> = {};
  for (const [targetField, syntraName] of Object.entries(document.account.fields)) {
    const values = asValues(readPath(item, targetField));
    if (values) attributes[syntraName] = values;
  }
  const enabledWhen = document.account.enabledWhen;
  if (enabledWhen) {
    const actual = asValues(readPath(item, enabledWhen.at))?.[0];
    if (actual !== undefined) attributes.enabled = [String(actual === enabledWhen.equals)];
  }

  const correlation = document.account.correlationAt
    ? asValues(readPath(item, document.account.correlationAt))?.[0]
    : undefined;

  return {
    anchor,
    objectType: 'user',
    // These targets have no directory tree. The anchor stands in for the DN so
    // that everything downstream keyed on one keeps working, and correlation
    // is carried as an attribute rather than smuggled into a fake DN.
    dn: correlation ?? anchor,
    attributes,
  };
}

const PREVIEW_ACCOUNTS = 5;

/**
 * The first page as the connector will read it, for the connection test: the
 * mapped accounts, how many were skipped, and the fields it leaves unread.
 * Field NAMES only for the unread ones; their values stay at the target.
 */
function accountPreview(document: ResolvedHttpConnectorDocument, items: unknown[]): AccountPreview {
  const accounts: AccountPreview['accounts'] = [];
  let skipped = 0;
  for (const item of items) {
    const record = excluded(document.account.exclude, item) ? null : toRecord(document, item);
    if (record === null) {
      skipped += 1;
      continue;
    }
    if (accounts.length < PREVIEW_ACCOUNTS) {
      accounts.push({
        anchor: record.anchor,
        name: record.dn,
        enabled: observedEnabled(record),
        attributes: record.attributes,
      });
    }
  }

  const account = document.account;
  const read = new Set(
    [
      account.anchorAt,
      account.correlationAt,
      account.enabledWhen?.at,
      account.provenance?.path,
      ...Object.keys(account.fields),
      ...account.exclude.map((rule) => rule.at),
    ]
      .filter((path): path is string => path !== undefined)
      .flatMap((path) => [path, path.split('.')[0]]),
  );
  const first = items.find((item) => item !== null && typeof item === 'object' && !Array.isArray(item));
  const unreadFields = first
    ? Object.keys(first).filter((key) => !read.has(key)).sort()
    : [];
  return { accounts, skipped, unreadFields };
}

/** Whether the item matches one of `account.exclude`. */
function excluded(rules: readonly FieldEquals[], item: unknown): boolean {
  return rules.some((rule) => asValues(readPath(item, rule.at))?.[0] === rule.equals);
}

function provenanceValues(
  item: unknown,
  selector: NonNullable<ResolvedHttpConnectorDocument['account']['provenance']>,
): string[] {
  if (selector.kind === 'scalar') return asValues(readPath(item, selector.path)) ?? [];
  const collection = readPath(item, selector.path);
  if (!Array.isArray(collection)) return [];
  return collection.flatMap((entry) => {
    if (selector.whereAt !== undefined) {
      const actual = asValues(readPath(entry, selector.whereAt))?.[0];
      if (actual !== selector.whereEquals) return [];
    }
    return asValues(readPath(entry, selector.valueAt)) ?? [];
  });
}

async function findCreateCollision(
  config: Resolved,
  correlationKey: string,
): Promise<unknown | undefined> {
  const { document, credential } = config;
  const correlationAt = document.account.correlationAt;
  if (correlationAt === undefined) return undefined;
  const wanted = correlationKey.toLocaleLowerCase();
  const candidates = document.account.find
    ? findCandidates(config, correlationKey)
    : paginate(document, credential, document.account.list);
  for await (const item of candidates) {
    const correlation = asValues(readPath(item, correlationAt))?.[0];
    if (correlation?.toLocaleLowerCase() === wanted) return item;
  }
  return undefined;
}

/**
 * What `account.find` answers for one correlation key: a list, or with no
 * paging a single object, and nothing for a not-found status.
 */
async function* findCandidates(config: Resolved, correlationKey: string): AsyncIterable<unknown> {
  const { document, credential } = config;
  const spec = document.account.find;
  if (spec === undefined) return;
  const vars = { correlationKey };
  const path = renderPath(spec.path, vars);
  if (spec.paging.style !== 'none') {
    yield* paginate(document, credential, { ...spec, path }, vars);
    return;
  }
  const response = await readRequest(document, credential, {
    path,
    query: firstPageQuery(spec, vars),
  });
  if (response.status >= 400) {
    const failed = errorFailure(document, response, [credential]);
    if (failed.failure === 'not_found') return;
    throw new Error(`Looking up ${correlationKey} failed: ${failed.message}`);
  }
  const refused = bodyFailure(document, response.body, [credential]);
  if (refused) {
    if (refused.failure === 'not_found') return;
    throw new Error(`Looking up ${correlationKey} failed: ${refused.message}`);
  }
  const found = spec.itemsAt ? readPath(response.body, spec.itemsAt) : response.body;
  if (Array.isArray(found)) yield* found;
  else if (found !== null && typeof found === 'object') yield found;
}

async function runWrite(
  config: Resolved,
  spec: WriteSpec | undefined,
  vars: TemplateVars,
  what: string,
): Promise<WriteResult> {
  if (spec === undefined) {
    // Not a failure to retry. The document does not describe this operation,
    // and it will not describe it on the third attempt either.
    return { ok: false, message: `this target cannot ${what}`, failure: 'rejected' };
  }

  const { document, credential } = config;
  let path: string;
  try {
    path = renderPath(spec.path, vars);
  } catch (cause) {
    return {
      ok: false,
      message: cause instanceof Error ? cause.message : String(cause),
      failure: 'rejected',
    };
  }

  const body = spec.body === undefined ? undefined : renderBody(spec.body, vars);
  let response;
  try {
    response = await httpRequest(document, credential, {
      method: spec.method,
      path,
      query: renderParams(spec.query, vars),
      headers: renderParams(spec.headers, vars),
      bodyFormat: spec.bodyFormat,
      ...(body === undefined || body === MISSING ? {} : { body }),
    });
  } catch (cause) {
    if (cause instanceof FormBodyError) return { ok: false, message: cause.message, failure: 'rejected' };
    throw cause;
  }

  if (response.status >= 400) {
    // The status, and the target's own message only where `failures.error`
    // names it, redacted: a target's error text can quote back what was
    // sent, and what was sent may include an initial password.
    const { failure, message } = errorFailure(document, response, [credential, vars.initialPassword]);
    const after = retryAfterMs(response.headers);
    return {
      ok: false,
      message,
      failure,
      ...(failure === 'throttled' && after !== undefined ? { retryAfterMs: after } : {}),
    };
  }

  // A 2xx is not yet a success for a target that reports refusals in the
  // body. Its explanation is the target's own words, redacted, and never the
  // request that provoked them.
  const refused = bodyFailure(document, response.body, [credential, vars.initialPassword]);
  if (refused) return { ok: false, message: refused.message, failure: refused.failure };

  const anchor = spec.anchorAt
    ? asValues(readPath(response.body, spec.anchorAt))?.[0]
    : undefined;
  return { ok: true, message: what, ...(anchor === undefined ? {} : { anchor }) };
}

/** The five entities an HTML escaper produces, and their numeric spellings. */
function unescapeHtml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#0*39|#x0*27);/gi, (_match, entity: string) => {
    switch (entity.toLowerCase()) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      default:
        return "'";
    }
  });
}

/** A name as lookups compare it: trimmed, and case folded. */
function foldName(text: string): string {
  return text.trim().toLocaleLowerCase();
}

type Lookups = { ok: true; lookups: Record<string, string> } | { ok: false; result: WriteResult };

/** The ids of the items `spec.list` answers whose name is `value`. */
async function matchingIds(config: Resolved, spec: LookupSpec, value: string): Promise<string[]> {
  const { document, credential } = config;
  const vars = { value };
  const wanted = foldName(value);
  const ids = new Set<string>();
  for await (const item of paginate(
    document,
    credential,
    { ...spec.list, path: renderPath(spec.list.path, vars) },
    vars,
  )) {
    const name = asValues(readPath(item, spec.nameAt))?.[0];
    if (name === undefined) continue;
    if (foldName(spec.htmlEscaped ? unescapeHtml(name) : name) !== wanted) continue;
    const id = asValues(readPath(item, spec.idAt))?.[0];
    if (id !== undefined) ids.add(id);
  }
  return [...ids];
}

/**
 * The id of the one item named `value`, creating it when the lookup may.
 *
 * A read that fails throws, as every other read here does, so the write is
 * retried rather than made without the field.
 */
async function resolveLookup(
  config: Resolved,
  name: string,
  spec: LookupSpec,
  value: string,
  actionId: string,
): Promise<{ ok: true; id: string } | { ok: false; result: WriteResult }> {
  const refuse = (message: string): { ok: false; result: WriteResult } => ({
    ok: false,
    result: { ok: false, message, failure: 'rejected' },
  });
  const pick = (ids: string[]) =>
    ids.length > 1
      ? refuse(`${ids.length} ${name} entries at the target are named "${value}". Rename or remove all but one.`)
      : ({ ok: true, id: ids[0]! } as const);

  const found = await matchingIds(config, spec, value);
  if (found.length > 0) return pick(found);
  if (spec.create === undefined) {
    return refuse(`There is no ${name} named "${value}" at the target, and the document does not create one.`);
  }

  const created = await runWrite(config, spec.create, { actionId, value }, `create ${name} "${value}"`);
  if (created.ok && created.anchor !== undefined) return { ok: true, id: created.anchor };
  if (!created.ok && created.failure === 'conflict') {
    // Made by somebody else, or by another write, since the read: use it.
    const again = await matchingIds(config, spec, value);
    if (again.length > 0) return pick(again);
  }
  if (created.ok) return refuse(`Created ${name} "${value}", but the target returned no id for it.`);
  return { ok: false, result: { ...created, message: `Creating ${name} "${value}" failed: ${created.message}` } };
}

/**
 * The ids every lookup the given writes refer to resolves to, for these
 * attributes. A lookup whose attribute has no value is left out, so its
 * placeholder renders as nothing and its field is not sent.
 */
async function resolveLookups(
  config: Resolved,
  specs: (WriteSpec | undefined)[],
  attributes: Record<string, string[]> | undefined,
  actionId: string,
): Promise<Lookups> {
  const declared = config.document.lookups;
  const lookups: Record<string, string> = {};
  const names = new Set(specs.flatMap((spec) => (spec === undefined ? [] : lookupReferences(spec))));
  for (const name of names) {
    if (!Object.hasOwn(declared, name)) continue;
    const spec = declared[name]!;
    const value = attributes !== undefined && Object.hasOwn(attributes, spec.attribute)
      ? attributes[spec.attribute]?.[0]?.trim()
      : undefined;
    if (value === undefined || value === '') continue;
    const resolved = await resolveLookup(config, name, spec, value, actionId);
    if (!resolved.ok) return resolved;
    lookups[name] = resolved.id;
  }
  return { ok: true, lookups };
}

/** Whether `attributes` carries a non-empty value for `name`. */
function hasValue(attributes: Record<string, string[]> | undefined, name: string): boolean {
  if (attributes === undefined || !Object.hasOwn(attributes, name)) return false;
  return (attributes[name] ?? []).some((value) => value.trim() !== '');
}

/** An account's follow-up writes, in order, stopping at the first that fails. */
async function runFollowUps(
  config: Resolved,
  specs: (WriteSpec & { when: string })[],
  vars: TemplateVars,
): Promise<WriteResult> {
  for (const [index, spec] of specs.entries()) {
    const result = await runWrite(config, spec, vars, `run follow-up ${index + 1} (${spec.when})`);
    if (!result.ok) return { ...result, message: `follow-up ${spec.method} ${spec.path} failed: ${result.message}` };
  }
  return { ok: true, message: 'follow-ups' };
}

/**
 * A target connector driven entirely by a JSON document.
 *
 * See `document.ts` for why this exists instead of a script host, and for the
 * two structural rules it enforces: no `DELETE` on an account operation other
 * than `account.delete`, and no expression language anywhere.
 */
export const httpTargetConnector: TargetConnector<Config> & {
  readBack(config: Config, anchor: string): Promise<TargetReadBack>;
} = {
  async test(raw) {
    const config = normalise(raw);
    const { document, credential } = config;
    const list = document.account.list;
    try {
      const response = await readRequest(document, credential, {
        path: list.path,
        query: firstPageQuery(list),
      });
      if (response.status === 401 || response.status === 403) {
        return { ok: false, message: 'the credential was refused' };
      }
      if (response.status >= 400) {
        return { ok: false, message: errorFailure(document, response, [credential]).message };
      }
      const refused = bodyFailure(document, response.body, [credential]);
      if (refused) return { ok: false, message: refused.message };
      const items = pageItems(list, response.body);
      return {
        ok: true,
        message: `Connected to ${document.name}`,
        sampleCounts: { user: items.length, group: 0, orgUnit: 0 },
        preview: accountPreview(document, items),
        // The rights this connector needs cannot be read from a REST API that
        // does not publish them, and `unverified` is deliberately not a polite
        // `granted` — see `ConnectorRight`.
        rights: [
          { right: 'createUser', status: 'unverified', detail: 'not published by this API' },
          { right: 'modifyUser', status: 'unverified', detail: 'not published by this API' },
          { right: 'moveUser', status: 'unverified', detail: 'not published by this API' },
          {
            right: 'modifyMembership',
            status: 'unverified',
            detail: 'not published by this API',
          },
        ],
      };
    } catch (cause) {
      return { ok: false, message: cause instanceof Error ? cause.message : String(cause) };
    }
  },

  async discoverSchema(raw): Promise<SchemaDescriptor> {
    const { document } = normalise(raw);
    // From the document, not from the wire. A REST API has no schema endpoint
    // to interrogate, and the mapped fields are exactly the ones this
    // connector can read or write — which is the question the caller is
    // asking.
    return {
      objectClasses: ['user'],
      attributes: [
        ...new Set([
          ...Object.values(document.account.fields),
          ...(document.account.enabledWhen ? ['enabled'] : []),
        ]),
      ].sort(),
    };
  },

  async *read(raw): AsyncIterable<SourceRecord> {
    const config = normalise(raw);
    for await (const item of paginate(
      config.document,
      config.credential,
      config.document.account.list,
    )) {
      if (excluded(config.document.account.exclude, item)) continue;
      const record = toRecord(config.document, item);
      if (record) yield record;
    }
  },

  async *listEntitlements(raw): AsyncIterable<DiscoveredEntitlement> {
    const config = normalise(raw);
    const spec = config.document.entitlement;
    if (!spec) return;
    for await (const item of paginate(config.document, config.credential, spec.list)) {
      const externalId = asValues(readPath(item, spec.anchorAt))?.[0];
      const displayName = asValues(readPath(item, spec.displayNameAt))?.[0];
      if (externalId === undefined || displayName === undefined) continue;
      const description = spec.descriptionAt
        ? asValues(readPath(item, spec.descriptionAt))?.[0]
        : undefined;
      yield {
        externalId,
        // No directory tree here either. Memberships come back as ids, so the
        // id is what a membership resolves against.
        dn: externalId,
        type: spec.type,
        displayName,
        ...(description === undefined ? {} : { description }),
      };
    }
  },

  // Only a document that describes containers places accounts in them. One
  // that does not is a flat target, and the run skips the container check.
  placesAccountsInContainers(raw): boolean {
    return normalise(raw).document.container !== undefined;
  },

  async *listContainers(raw): AsyncIterable<{ dn: string }> {
    const config = normalise(raw);
    const spec = config.document.container;
    // Nothing, not everything. A target with no containers is one where an
    // account is not placed anywhere, and `listContainers` yielding nothing is
    // how that is already spelled.
    if (!spec) return;
    for await (const item of paginate(config.document, config.credential, spec.list)) {
      const dn = asValues(readPath(item, spec.dnAt))?.[0];
      if (dn !== undefined) yield { dn };
    }
  },

  /**
   * One account, observed after a write.
   *
   * A single GET when the document declares `account.read`; otherwise the
   * shared enumeration. Either way the entitlement half is the shared,
   * all-or-incomplete walk — this only makes FINDING the account cheaper.
   */
  async readBack(raw, anchor): Promise<TargetReadBack> {
    const config = normalise(raw);
    const { document, credential } = config;
    const spec = document.account.read;
    if (spec === undefined) return readBackByEnumeration(httpTargetConnector, raw, anchor);

    const response = await readRequest(document, credential, {
      path: renderPath(spec.path, { anchor }),
      query: renderParams(spec.query, { anchor }),
    });
    const absent = { account: null, entitlementIds: [], enabled: null, complete: true };
    if (response.status >= 400) {
      const failed = errorFailure(document, response, [credential]);
      if (failed.failure === 'not_found') return absent;
      throw new Error(`reading the account back failed: ${failed.message}`);
    }
    const refused = bodyFailure(document, response.body, [credential]);
    if (refused) {
      if (refused.failure === 'not_found') return absent;
      throw new Error(`reading the account back failed: ${refused.message}`);
    }
    const item = spec.itemAt ? readPath(response.body, spec.itemAt) : response.body;
    const account = toRecord(document, item);
    if (account === null) {
      throw new Error('reading the account back answered with no anchor');
    }
    if (account.anchor !== anchor) {
      // Never a different account's state reported as this one's.
      throw new Error('reading the account back answered with a different account');
    }
    return completeReadBack(httpTargetConnector, raw, account);
  },

  async readEntitlementMembers(raw, entitlementDn): Promise<string[]> {
    const config = normalise(raw);
    const spec = config.document.entitlement?.members;
    if (!spec) {
      // Thrown, not returned empty. An empty list is indistinguishable from a
      // group with no members, and the run would propose revoking the
      // entitlement from everybody who holds it. Throwing marks the
      // entitlement `unreadable`, which makes every rule naming it
      // unresolvable rather than silently destructive.
      throw new Error('The connector document does not describe how to read memberships.');
    }

    const members: string[] = [];
    // `paginate` throws rather than returning what it managed to fetch, which
    // is what makes this all-or-nothing rather than "as much as we got".
    const vars = { entitlementId: entitlementDn, anchor: entitlementDn };
    for await (const item of paginate(
      config.document,
      config.credential,
      { ...spec, path: renderPath(spec.path, vars) },
      vars,
    )) {
      const member = asValues(readPath(item, spec.memberAnchorAt))?.[0];
      if (member !== undefined) members.push(member);
    }
    return members;
  },

  async write(raw, op: WriteOperation): Promise<WriteResult> {
    const config = normalise(raw);
    try {
      return await writeOperation(config, op);
    } catch (cause) {
      // A refused credential or a malformed key is the same on the next
      // attempt; `safeWrite` would read the throw as `transient`.
      if (cause instanceof TokenRequestError) {
        return {
          ok: false,
          message: cause.message,
          failure: cause.failure,
          ...(cause.retryAfterMs === undefined ? {} : { retryAfterMs: cause.retryAfterMs }),
        };
      }
      throw cause;
    }
  },
};

/** One write against the target. `write` classifies what it throws. */
async function writeOperation(config: Resolved, op: WriteOperation): Promise<WriteResult> {
  const account = config.document.account;
  const entitlement = config.document.entitlement;

  switch (op.op) {
    // Moved exactly as it is created: not at all, there being no containers.
    case 'move_container':
    case 'create_container':
      // A document-driven HTTP target describes account and entitlement
      // operations only. There is no container document to POST, and
      // inventing one from the account document would write an account
      // shape to an endpoint that expects none.
      return {
        ok: false,
        message:
          'This target has no containers. Nothing to create.',
        failure: 'rejected',
      };

    case 'create_account': {
      if (
        account.create === undefined ||
        account.correlationAt === undefined ||
        account.provenance === undefined
      ) {
        return {
          ok: false,
          message:
            'Cannot create accounts: the connector document must declare create, correlationAt and provenance read-back.',
          failure: 'rejected',
        };
      }
      const followWithDisable = !op.enabled && account.createsEnabled;
      if (followWithDisable && account.disable === undefined) {
        return {
          ok: false,
          message: `Not created: ${op.correlationKey} is to start disabled, and the connector document declares no disable.`,
          failure: 'rejected',
        };
      }
      const followUps = account.followUps.filter((spec) => hasValue(op.attributes, spec.when));
      // Filled in once the collision check has passed: an account that
      // already exists and is not ours must not create a department first.
      let lookups: Record<string, string> = {};
      // A target whose create always enables gets the disable straight
      // after, and again on an adopting retry: the first attempt may have
      // created the account and never got as far as disabling it.
      const settle = async (created: WriteResult): Promise<WriteResult> => {
        if (!created.ok) return created;
        if (!followWithDisable && followUps.length === 0) return created;
        if (created.anchor === undefined) {
          return { ok: false, message: `Created ${op.correlationKey}, but the target returned no id to write to.`, failure: 'rejected' };
        }
        const followed = await runFollowUps(config, followUps, {
          actionId: op.actionId,
          anchor: created.anchor,
          attributes: op.attributes,
          lookups,
        });
        if (!followed.ok) {
          return { ...followed, message: `Created ${op.correlationKey}, but ${followed.message}` };
        }
        if (!followWithDisable) return created;
        const disabled = await runWrite(
          config,
          account.disable,
          { actionId: op.actionId, anchor: created.anchor, enabled: false },
          'disable an account',
        );
        return disabled.ok
          ? created
          : { ...disabled, message: `Created ${op.correlationKey}, but disabling it failed: ${disabled.message}` };
      };

      const existing = await findCreateCollision(config, op.correlationKey);
      const adoptable =
        existing === undefined
          ? undefined
          : asValues(readPath(existing, account.anchorAt))?.[0];
      const ours =
        existing !== undefined &&
        adoptable !== undefined &&
        provenanceValues(existing, account.provenance).includes(op.actionId);
      if (existing === undefined || ours) {
        // An adopted account still gets its follow-ups, so they need theirs.
        const resolved = await resolveLookups(
          config,
          [...(existing === undefined ? [account.create] : []), ...followUps],
          op.attributes,
          op.actionId,
        );
        if (!resolved.ok) {
          return { ...resolved.result, message: `Not created: ${op.correlationKey}. ${resolved.result.message}` };
        }
        lookups = resolved.lookups;
      }
      if (existing !== undefined) {
        if (ours && adoptable !== undefined) {
          return settle({
            ok: true,
            message: 'adopted the account this action already created',
            anchor: adoptable,
          });
        }
        return {
          ok: false,
          message: `Account ${op.correlationKey} already exists and was not created by Syntra.`,
          failure: 'conflict',
        };
      }
      return settle(
        await runWrite(
          config,
          account.create,
          {
            actionId: op.actionId,
            correlationKey: op.correlationKey,
            attributes: op.attributes,
            enabled: op.enabled,
            initialPassword: op.initialPassword,
            lookups,
          },
          'create an account',
        ),
      );
    }

    case 'update_account': {
      const followUps = account.followUps.filter((spec) => hasValue(op.attributes, spec.when));
      // Only for a document that can update at all: `runWrite` refuses the
      // rest, and a lookup must not create anything for a write never made.
      let lookups: Record<string, string> = {};
      if (account.update !== undefined) {
        const resolved = await resolveLookups(config, [account.update, ...followUps], op.attributes, op.actionId);
        if (!resolved.ok) return { ...resolved.result, message: `Not updated. ${resolved.result.message}` };
        lookups = resolved.lookups;
      }
      const vars = { actionId: op.actionId, anchor: op.anchor, attributes: op.attributes, lookups };
      const updated = await runWrite(config, account.update, vars, 'update an account');
      if (!updated.ok) return updated;
      const followed = await runFollowUps(config, followUps, vars);
      return followed.ok ? updated : { ...followed, message: `Updated the account, but ${followed.message}` };
    }

    case 'enable_account':
      return runWrite(
        config,
        account.enable,
        { actionId: op.actionId, anchor: op.anchor, enabled: true },
        'enable an account',
      );

    case 'disable_account':
      return runWrite(
        config,
        account.disable,
        { actionId: op.actionId, anchor: op.anchor, enabled: false, reason: op.reason },
        'disable an account',
      );

    case 'archive_account': {
      // The entitlements come off FIRST, and a failure to remove one stops
      // the archive. Archiving an account while it still holds the
      // entitlements Provision manages leaves access in place behind an
      // object nobody looks at any more, which is the opposite of what
      // archiving is for.
      for (const entitlementId of op.entitlementDns) {
        const revoked = await runWrite(
          config,
          entitlement?.revoke,
          { actionId: op.actionId, anchor: op.anchor, entitlementId },
          'revoke an entitlement',
        );
        if (!revoked.ok) return revoked;
      }
      return runWrite(
        config,
        account.archive,
        { actionId: op.actionId, anchor: op.anchor, enabled: false },
        'archive an account',
      );
    }

    case 'delete_account':
      return deleteAccount(config, op.anchor);

    case 'rename_account':
      return runWrite(
        config,
        account.rename,
        { actionId: op.actionId, anchor: op.anchor, correlationKey: op.correlationKey },
        'rename an account',
      );

    case 'grant_entitlement':
      return runWrite(
        config,
        entitlement?.grant,
        { actionId: op.actionId, anchor: op.anchor, entitlementId: op.entitlementId },
        'grant an entitlement',
      );

    case 'revoke_entitlement':
      return runWrite(
        config,
        entitlement?.revoke,
        { actionId: op.actionId, anchor: op.anchor, entitlementId: op.entitlementId },
        'revoke an entitlement',
      );
  }
}

const anchorOf = (document: ResolvedHttpConnectorDocument, item: unknown): string | undefined =>
  asValues(readPath(item, document.account.anchorAt))?.[0];

/** The account's item from the account list, or null when the list does not return it. */
async function listedItem(config: Resolved, anchor: string): Promise<unknown | null> {
  const { document, credential } = config;
  for await (const item of paginate(document, credential, document.account.list)) {
    if (anchorOf(document, item) === anchor) return item;
  }
  return null;
}

/**
 * The account's item as the target holds it now, or null when it is gone.
 *
 * `account.read` first, where declared, because it is one request. Its
 * not-found is NOT taken as absence: a read path that answers 404 for every
 * anchor would turn every delete into "already gone" without a request being
 * sent. Absence is decided by the account list, the same read the run planned
 * the delete from.
 */
async function currentItem(config: Resolved, anchor: string): Promise<unknown | null> {
  const { document, credential } = config;
  const spec = document.account.read;
  if (spec !== undefined) {
    const response = await readRequest(document, credential, {
      path: renderPath(spec.path, { anchor }),
      query: renderParams(spec.query, { anchor }),
    });
    if (response.status >= 400) {
      const failed = errorFailure(document, response, [credential]);
      if (failed.failure !== 'not_found') throw new Error(`Reading account ${anchor} failed: ${failed.message}`);
    } else {
      const refused = bodyFailure(document, response.body, [credential]);
      if (refused !== undefined && refused.failure !== 'not_found') {
        throw new Error(`Reading account ${anchor} failed: ${refused.message}`);
      }
      if (refused === undefined) {
        const item = spec.itemAt ? readPath(response.body, spec.itemAt) : response.body;
        if (anchorOf(document, item) === anchor) return item;
      }
    }
  }
  return listedItem(config, anchor);
}

/**
 * `delete_account` through `account.delete`.
 *
 * Read first, like the native Entra ID connector: the run proposed this for an
 * account it saw disabled, and one somebody has since re-enabled, or whose
 * enabled state this document cannot read, is refused. An account already
 * gone is the state asked for, which is what makes a retry after a lost
 * answer safe.
 *
 * Recorded as deleted only on a status in `successStatuses` with no failure
 * in the body, or on a not-found the account list confirms. Every other
 * answer, a timeout and a 5xx included, is a failure and the account stays
 * recorded as it was.
 */
async function deleteAccount(config: Resolved, anchor: string): Promise<WriteResult> {
  const { document, credential } = config;
  const spec = document.account.delete;
  if (spec === undefined) {
    return {
      ok: false,
      message: `Not deleted: connector document "${document.name}" declares no delete.`,
      failure: 'rejected',
    };
  }

  try {
    const item = await currentItem(config, anchor);
    if (item === null) return { ok: true, message: 'account already deleted' };
    if (excluded(document.account.exclude, item)) {
      return {
        ok: false,
        message: `Not deleted: account ${anchor} is excluded by the connector document.`,
        failure: 'rejected',
      };
    }
    const record = toRecord(document, item);
    const enabled = record === null ? null : observedEnabled(record);
    if (enabled !== false) {
      return {
        ok: false,
        message:
          enabled === true
            ? `Not deleted: account ${anchor} is enabled in ${document.name}. Disable it first.`
            : `Not deleted: ${document.name} does not report whether account ${anchor} is enabled.`,
        failure: 'rejected',
      };
    }

    let path: string;
    try {
      path = renderPath(spec.path, { anchor });
    } catch (cause) {
      return {
        ok: false,
        message: `Not deleted: ${cause instanceof Error ? cause.message : String(cause)}`,
        failure: 'rejected',
      };
    }
    const response = await httpRequest(document, credential, {
      method: spec.method,
      path,
      query: renderParams(spec.query, { anchor }),
      headers: renderParams(spec.headers, { anchor }),
    });

    // A not-found is "already gone" only when the document says so AND the
    // account list no longer returns the account. A delete path that answers
    // 404 for everything would otherwise record every account deleted.
    const confirmGone = async (answer: string): Promise<WriteResult> => {
      if ((await listedItem(config, anchor)) === null) {
        return { ok: true, message: 'account already deleted' };
      }
      return {
        ok: false,
        message: `Not deleted: ${spec.method} ${spec.path} answered ${answer}, and account ${anchor} is still listed. Check the delete path.`,
        failure: 'rejected',
      };
    };

    if (spec.successStatuses.includes(response.status)) {
      const refused = bodyFailure(document, response.body, [credential]);
      if (refused === undefined) return { ok: true, message: 'account deleted' };
      if (refused.failure === 'not_found' && spec.notFoundMeansDeleted) return confirmGone('not found');
      return { ok: false, message: `Not deleted: ${refused.message}`, failure: refused.failure };
    }

    if (response.status >= 400) {
      const failed = errorFailure(document, response, [credential]);
      if (failed.failure === 'not_found' && spec.notFoundMeansDeleted) {
        return confirmGone(`HTTP ${response.status}`);
      }
      const after = retryAfterMs(response.headers);
      return {
        ok: false,
        message: `Not deleted: ${failed.message}`,
        failure: failed.failure,
        ...(failed.failure === 'throttled' && after !== undefined ? { retryAfterMs: after } : {}),
      };
    }

    // A 2xx the document does not list, or a redirect. The delete may or may
    // not have happened: retried, and the retry's read decides.
    return {
      ok: false,
      message: `Not deleted: ${spec.method} ${spec.path} answered HTTP ${response.status}, which is not in the delete's success statuses.`,
      failure: 'transient',
    };
  } catch (cause) {
    // `write` classifies a refused or failing token endpoint.
    if (cause instanceof TokenRequestError) throw cause;
    const thrown = thrownWriteResult(cause);
    return { ...thrown, message: `Not deleted: ${thrown.message}` };
  }
}
