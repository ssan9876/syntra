import { z } from 'zod';
import { httpNamingPolicy } from '../naming.js';

/**
 * A declarative connector: how to talk to one REST API, written as JSON.
 *
 * This exists instead of a script host. HelloID's answer to "we need to
 * provision into system X" is a PowerShell script per system, executed by the
 * product; the same capability, in this product, would mean that anybody who
 * can edit a target's configuration can run code in the API process — which
 * is a strictly larger privilege than administering a target, and one nobody
 * would have chosen to grant on purpose. A document is data. It is read,
 * validated by this schema, and used to fill in blanks in requests whose shape
 * is decided here rather than by the document.
 *
 * The cost is honest: a target that needs real logic (a multi-step create, a
 * response that has to be reshaped) cannot be expressed. That is a target for
 * a hand-written connector, and the two live side by side in the registry.
 */

const trimmed = z.string().trim().min(1);

/**
 * A dotted path into a JSON response — `value`, `data.items`, `name.givenName`.
 *
 * No wildcards, no filters, no bracket syntax. A path expression rich enough
 * to select is a path expression rich enough to be a second language nobody
 * asked for; this one reads properties and nothing else.
 */
export const httpJsonPath = z
  .string()
  .trim()
  .min(1)
  // `@` and `$` are here for Microsoft Graph, whose real property names are
  // `@odata.nextLink` and `$select`. A segment of digits is a list position,
  // so `emails.0.value` reads the first entry. `constructor`, `__proto__` and
  // `prototype` are refused by name: `readPath` checks own properties too, but
  // a path that cannot be written is better than one that is merely defused.
  .regex(/^([@$a-zA-Z_][a-zA-Z0-9_-]*|\d+)(\.([@$a-zA-Z_][a-zA-Z0-9_-]*|\d+))*$/, {
    message: 'A dotted property path, e.g. "value", "data.items" or "emails.0.value"',
  })
  .refine(
    (v) => !/(^|\.)(constructor|__proto__|prototype)(\.|$)/.test(v),
    { message: 'That property name is not readable' },
  );

/**
 * A path under `baseUrl`. Must start with `/` and must not contain `..`.
 *
 * `..` is refused HERE, on the literal text, as well as by the escaping in
 * `renderPath` — the two catch different things. Escaping stops a `..` that
 * arrives inside an anchor at run time; this stops one an administrator writes
 * into the document, which escaping never sees.
 */
const requestPath = z
  .string()
  .trim()
  .min(1)
  .startsWith('/')
  .refine((v) => !v.includes('..'), { message: 'A path may not contain ".."' });

/**
 * The methods a document may name for an ACCOUNT operation other than
 * `delete`. `DELETE` is absent, and its absence is the point.
 *
 * The one operation that destroys an account is `account.delete` below, run
 * only for `delete_account`: proposed for a disabled leaver, counted against
 * the delete threshold, and checked against the target before it is sent. A
 * document that could write `"archive": { "method": "DELETE", ... }` would
 * delete through the back door, wearing the name of the operation that exists
 * to avoid it, with no disabled check and no delete threshold.
 *
 * Refused by the schema, so it is a configuration error at save time rather
 * than four thousand destroyed accounts at apply time.
 */
const accountMethod = z.enum(['POST', 'PUT', 'PATCH']);

/**
 * Membership operations may use `DELETE`, and this is not an inconsistency.
 *
 * `DELETE /groups/{group}/members/{user}` is how most REST APIs spell "revoke",
 * and what it destroys is the membership edge — which is exactly what
 * `revoke_entitlement` means and is exactly as reversible as granting it
 * again. The account is untouched. The distinction the rule above protects is
 * between removing an edge and removing a person.
 */
const membershipMethod = z.enum(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * How a response says where the next page is.
 *
 * `none` is a real answer and not a default to fall back into: a target that
 * returns everything in one response is common, and pretending otherwise
 * costs a wasted request. What is NOT allowed is guessing — see
 * `readEntitlementMembers`, where an incomplete read is the most dangerous
 * value in the subsystem.
 */
const paging = z.discriminatedUnion('style', [
  z.object({ style: z.literal('none') }),
  z.object({
    style: z.literal('cursor'),
    /** Where the next page's URL or token lives in the response. */
    nextAt: httpJsonPath,
    /**
     * Whether `nextAt` holds a whole URL (Microsoft Graph's `@odata.nextLink`)
     * or an opaque token to send back as a query parameter.
     */
    kind: z.enum(['url', 'token']).default('url'),
    /** The query parameter the token goes in, when `kind` is `token`. */
    tokenParam: trimmed.default('pageToken'),
  }),
  z.object({
    style: z.literal('offset'),
    limitParam: trimmed.default('limit'),
    offsetParam: trimmed.default('offset'),
    pageSize: z.number().int().positive().max(1000).default(200),
    /**
     * Where the response states how many items the whole collection holds
     * (Snipe-IT's `total`). Optional, and worth declaring wherever the API
     * publishes one.
     *
     * Without it the only terminator an offset API has is a short page — and
     * a server that silently caps `limit` below `pageSize` (Snipe-IT's
     * `max_results` setting does exactly that) answers EVERY page short, so
     * the walk would stop after the first one and return a partial list as a
     * whole one. With it, the walk continues until `offset` reaches the
     * total, and a page that comes back empty before then is an error rather
     * than an ending.
     */
    totalAt: httpJsonPath.optional(),
  }),
  /**
   * Numbered pages: `?page=1&per_page=100`, then `page=2`, and so on.
   *
   * Without `totalAt` the walk ends at the first EMPTY page, not the first
   * short one. A server that caps `per_page` below `pageSize` numbers its
   * pages by its own size, so asking for the next number is still right, and
   * a short page is not yet proof of the end.
   */
  z.object({
    style: z.literal('page'),
    pageParam: trimmed.default('page'),
    sizeParam: trimmed.default('per_page'),
    pageSize: z.number().int().positive().max(1000).default(100),
    /** The number of the first page: 0 (Mattermost) or 1 (most others). */
    firstPage: z.union([z.literal(0), z.literal(1)]).default(1),
    /** Where the response states the collection's item count. */
    totalAt: httpJsonPath.optional(),
  }),
  /**
   * The next page's URL in the `Link` response header, `rel="next"`
   * (RFC 8288). GitHub, Okta and Freshservice page this way.
   */
  z.object({ style: z.literal('link') }),
]);

/**
 * Query parameters. Values may hold placeholders; one that renders to nothing
 * leaves its parameter out.
 */
const queryMap = z.record(z.string(), z.string()).default({});

/** Reads a collection. */
export const httpListSpec = z.object({
  path: requestPath,
  /** Query parameters, e.g. `{"$select": "id,displayName"}`. */
  query: queryMap,
  /**
   * Where the array of items is. Absent means the body IS the array.
   */
  itemsAt: httpJsonPath.optional(),
  paging: paging.default({ style: 'none' }),
});

/** Writes something. */
const writeSpec = <T extends z.ZodType<string>>(method: T) =>
  z.object({
    method,
    path: requestPath,
    query: queryMap,
    /**
     * Headers for this request only, e.g. `If-Match`. Templated like the
     * query. The credential is never a placeholder.
     */
    headers: z.record(z.string(), z.string()).default({}),
    /** A templated body. Absent sends none. */
    body: z.unknown().optional(),
    /**
     * `json`, or `form` for `application/x-www-form-urlencoded`. A form body
     * is one flat object of scalars.
     */
    bodyFormat: z.enum(['json', 'form']).default('json'),
    /**
     * Where the target's identifier for the new object is in the response.
     * Only meaningful on `create`.
     */
    anchorAt: httpJsonPath.optional(),
  });

/**
 * `account.delete`: how the target deletes ONE account, named by its anchor.
 *
 * Its own shape rather than `writeSpec`: no body, and the path must name
 * `{{anchor}}`, so a delete can only ever address one account and never the
 * collection. `POST` is for an API that spells delete as
 * `POST /users/{{anchor}}/delete`.
 *
 * Only a status in `successStatuses` is a delete. Any other 2xx or a 3xx is
 * recorded as not deleted. A status in `failures.notFound` means "already
 * gone" only when `notFoundMeansDeleted` is set, and then only once a read
 * confirms the account is no longer there.
 */
const deleteSpec = z
  .object({
    method: z.enum(['DELETE', 'POST']).default('DELETE'),
    path: requestPath.refine((v) => v.includes('{{anchor}}'), {
      message: 'The delete path must name the account with {{anchor}}',
    }),
    query: queryMap,
    headers: z.record(z.string(), z.string()).default({}),
    successStatuses: z
      .array(z.number().int().min(200).max(299))
      .min(1)
      .max(10)
      .default([200, 204]),
    notFoundMeansDeleted: z.boolean().default(true),
  })
  .strict();

/**
 * Reads ONE object by its anchor — `GET /users/{{anchor}}`.
 *
 * Optional. Without it, read-back after a write enumerates the whole
 * collection to find one account, which is correct and, on a large target,
 * slow. `itemAt` is where the object sits in the response; absent means the
 * body IS the object.
 */
const readOneSpec = z.object({
  path: requestPath,
  query: queryMap,
  itemAt: httpJsonPath.optional(),
});

/** `at` equals `equals`, compared as text. */
const fieldEquals = z.object({ at: httpJsonPath, equals: z.string() }).strict();

/**
 * How a target's own field names map to the attribute names Syntra uses.
 *
 * Written target-side-first (`"id": "anchor"`) because that is the direction
 * a reader goes and the direction an administrator reads the target's own
 * documentation in.
 */
const fieldMap = z.record(httpJsonPath, trimmed);

const provenanceSelector = z.union([
  z.object({ kind: z.literal('scalar'), path: httpJsonPath }),
  z.object({
    kind: z.literal('collection'),
    path: httpJsonPath,
    valueAt: httpJsonPath,
    whereAt: httpJsonPath.optional(),
    whereEquals: trimmed.optional(),
  }).refine((value) => (value.whereAt === undefined) === (value.whereEquals === undefined), {
    message: 'whereAt and whereEquals must be supplied together',
  }),
]);

const accountResource = z.object({
  list: httpListSpec,
  /** Where each item's immutable identifier is. Never its display name. */
  anchorAt: httpJsonPath,
  /** Where the item's login-ish natural key is, for correlation. */
  correlationAt: httpJsonPath.optional(),
  /**
   * Where a create stores its exact action id. Together with `correlationAt`,
   * this lets a repeated create adopt only the object that the same action
   * made. Without both selectors, account creation is refused rather than
   * risking a duplicate after a lost response.
   */
  provenance: provenanceSelector.optional(),
  /** Target field → Syntra attribute, for everything else worth reading. */
  fields: fieldMap.default({}),
  /**
   * Where enabled state is, for a target that does not spell it as a
   * boolean: the account is enabled when the value at `at` equals `equals`.
   * Mattermost's is `{"at": "delete_at", "equals": "0"}`. Read as the
   * `enabled` attribute.
   */
  enabledWhen: fieldEquals.optional(),
  /**
   * Items that are not accounts Syntra manages (bots, service users), left
   * out of every read. An item matching any one rule is excluded.
   */
  exclude: z.array(fieldEquals).max(20).default([]),
  /**
   * Looks accounts up by correlation key before a create:
   * `GET /users/username/{{correlationKey}}` or `GET /users?email={{correlationKey}}`.
   *
   * Optional. Without it the create collision check enumerates the whole
   * collection. The answer may be a list (at `itemsAt`) or, with no paging,
   * one object; a status in `failures.notFound` means none. Every item is
   * still compared against `correlationAt` exactly, so a fuzzy search
   * endpoint is safe to name.
   */
  find: httpListSpec.optional(),
  /**
   * The target's create always makes an ENABLED account (Mattermost's does).
   * A create meant to be disabled, such as a pre-hire, is then followed by
   * `disable`.
   */
  createsEnabled: z.boolean().default(false),
  /** Reads one account by anchor, for read-back. See `readOneSpec`. */
  read: readOneSpec.optional(),
  create: writeSpec(accountMethod).optional(),
  update: writeSpec(accountMethod).optional(),
  enable: writeSpec(accountMethod).optional(),
  disable: writeSpec(accountMethod).optional(),
  archive: writeSpec(accountMethod).optional(),
  rename: writeSpec(accountMethod).optional(),
  /**
   * Deletes a disabled leaver's account, `deleteAfterDays` after departure.
   * Optional: a document without it never deletes. See `deleteSpec`.
   */
  delete: deleteSpec.optional(),
  /**
   * Further writes after a create or an update, each made only when the
   * account's attributes carry a value for `when`. For what a target changes
   * on an endpoint of its own: Mattermost's sign-in method is
   * `PUT /users/{id}/auth`, which `patch` ignores. Each must be safe to
   * repeat, because every update makes it again.
   */
  followUps: z
    .array(writeSpec(accountMethod).extend({ when: trimmed }))
    .max(5)
    .default([]),
});

const entitlementResource = z.object({
  list: httpListSpec,
  anchorAt: httpJsonPath,
  displayNameAt: httpJsonPath,
  descriptionAt: httpJsonPath.optional(),
  type: z.enum(['group', 'licence', 'role']).default('group'),
  /**
   * Reads the complete membership of one entitlement.
   *
   * Optional in the schema and required in practice: without it,
   * `readEntitlementMembers` throws, which marks the entitlement `unreadable`
   * and makes every rule naming it unresolvable. That is the correct
   * behaviour — see the contract on `TargetConnector.readEntitlementMembers`.
   * What must never happen is a partial list read as a whole one, so a
   * document with paging it cannot complete fails loudly rather than
   * returning what it managed to fetch.
   */
  members: httpListSpec.extend({ memberAnchorAt: httpJsonPath }).optional(),
  grant: writeSpec(membershipMethod).optional(),
  revoke: writeSpec(membershipMethod).optional(),
});

const containerResource = z.object({
  list: httpListSpec,
  /** Where the container's distinguished name or path is. */
  dnAt: httpJsonPath,
});

/**
 * A lookup name: what follows `lookup.` in a placeholder.
 */
const lookupName = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]*$/, {
  message: 'A lookup name is letters, digits, "_" and "-", e.g. "department"',
});

/**
 * Turns a NAME an attribute holds into the target's own id for it.
 *
 * Snipe-IT takes a user's department as `department_id: 7`, never as
 * `"Nursing"`, and a profile template knows the name. A lookup closes that
 * gap without an expression language: it reads `list` (where `{{value}}` is
 * the attribute's value), keeps the items whose `nameAt` equals the value,
 * ignoring case and surrounding space, and hands the one item's `idAt` to the
 * account write as `{{lookup.<name>}}`.
 *
 * Exactly one match, or the write fails. Two items with the same name is a
 * question for an administrator, not a coin toss. No match fails too, unless
 * the document declares `create`, which makes the item (with `{{value}}` in
 * its body) and uses the id it answers with. An attribute with no value
 * leaves `{{lookup.<name>}}` without one, so the field is left out of the
 * request, as for any other missing value.
 *
 * Resolved only when a create or an update is APPLIED. A preview never reads
 * or creates anything through a lookup.
 */
const lookupSpec = z
  .object({
    /** The Syntra attribute holding the name, e.g. `department`. */
    attribute: trimmed,
    /** Reads the candidates. `{{value}}` is the name, e.g. `{"search": "{{value}}"}`. */
    list: httpListSpec,
    /** Where each candidate's name is. */
    nameAt: httpJsonPath,
    /** Where each candidate's id is. */
    idAt: httpJsonPath,
    /**
     * The target HTML-escapes the names it answers with: Snipe-IT sends
     * `R&amp;D` for `R&D`. Compared after unescaping, or a name with an `&`
     * in it would never match and, with `create`, be created on every write.
     */
    htmlEscaped: z.boolean().default(false),
    /** Creates the item when none matches. Its `anchorAt` is required. */
    create: writeSpec(z.literal('POST'))
      .refine((spec) => spec.anchorAt !== undefined, {
        message: 'A lookup create must say where the new id is (anchorAt)',
        path: ['anchorAt'],
      })
      .optional(),
  })
  .strict();

/** `{{lookup.<name>}}` and `{{ lookup.<name>|number }}` alike. */
const LOOKUP_REFERENCE = /\{\{\s*lookup\.([a-zA-Z_][a-zA-Z0-9_-]*)/g;

/** The lookup names a piece of a document refers to. */
export function lookupReferences(template: unknown): string[] {
  const text = JSON.stringify(template ?? null);
  return [...new Set([...text.matchAll(LOOKUP_REFERENCE)].map((match) => match[1]!))];
}

/**
 * How this target authenticates.
 *
 * The document names the SHAPE; the credential itself comes from the vault at
 * run time and is never part of the document. A document is tenant
 * configuration an administrator edits on a form and that appears in exports;
 * a bearer token in it would be a credential stored in plaintext in a JSON
 * column, which is the thing `Secret` exists to prevent.
 */
export const httpAuth = z.discriminatedUnion('type', [
  z.object({ type: z.literal('bearer') }),
  /**
   * HTTP Basic. The vault credential is the password, sent with `username`.
   *
   * `credentialAs: "username"` is for an API that takes its key as the user
   * name and ignores the password (BambooHR): the credential is sent as the
   * user name, with `x` as the password, and `username` is left out.
   */
  z
    .object({
      type: z.literal('basic'),
      username: trimmed.optional(),
      credentialAs: z.enum(['password', 'username']).default('password'),
    })
    .refine((value) => (value.credentialAs === 'password') === (value.username !== undefined), {
      message: 'username is required, except with credentialAs "username", where it is left out',
      path: ['username'],
    }),
  z.object({
    type: z.literal('header'),
    /** e.g. `X-Api-Key`. The value is the vault credential. */
    header: trimmed,
    /** Prefix put in front of the credential, e.g. `Token `. */
    prefix: z.string().default(''),
  }),
  /**
   * OAuth 2.0 client credentials, which is what the two targets anybody
   * actually asks for require.
   *
   * Without this, `bearer` means a STATIC token — and Microsoft Graph's expire
   * in an hour, so an Entra ID document using it would work when an
   * administrator tested it and stop working overnight, silently, in a way
   * that looks like a credential problem rather than a design one. Shipping an
   * example document that cannot survive the night would be worse than
   * shipping none.
   *
   * The vault credential is the client SECRET. Nothing here holds it.
   */
  z.object({
    type: z.literal('oauth2'),
    tokenUrl: trimmed.refine((v) => /^https:\/\//i.test(v), {
      // https only, and not configurable. A client secret posted over http is
      // a client secret on the wire, and there is no deployment where that is
      // the right trade for one fewer certificate.
      message: 'tokenUrl must start with https://',
    }),
    clientId: trimmed,
    scope: trimmed.optional(),
    /**
     * `body` posts the client id and secret as form fields
     * (`client_secret_post`); `basic` sends them as HTTP Basic
     * (`client_secret_basic`), which some token endpoints require.
     */
    clientAuth: z.enum(['body', 'basic']).default('body'),
    /** Extra token request fields, e.g. `{"audience": "https://api.example.com"}`. */
    tokenParams: z
      .record(z.string().trim().min(1), z.string())
      .default({})
      .refine(
        (params) =>
          !Object.keys(params).some((key) =>
            ['grant_type', 'client_id', 'client_secret', 'scope'].includes(key.toLowerCase()),
          ),
        { message: 'grant_type, client_id, client_secret and scope are set by Syntra' },
      ),
  }),
  /**
   * A Google service account with domain-wide delegation: a JWT signed with
   * the service account's key, exchanged at the key's `token_uri` for a token
   * that acts as `subject`. See `google-service-account.ts`.
   *
   * The vault credential is the whole JSON key file. The token endpoint comes
   * from that key, so nothing here names a URL a credential is posted to.
   */
  z.object({
    type: z.literal('google_service_account'),
    /** The admin the service account acts as, e.g. `admin@example.com`. */
    subject: trimmed.max(320),
    /** OAuth scopes, each authorized for the client ID under domain-wide delegation. */
    scopes: z
      .array(trimmed.max(500).refine((v) => !/\s/.test(v), { message: 'One scope per entry, without spaces' }))
      .min(1)
      .max(50),
  }),
  /**
   * The credential as a query parameter, e.g. `?api_key=...`. Only for an API
   * that accepts nothing else: a URL ends up in proxy and server logs.
   */
  z.object({ type: z.literal('query'), param: trimmed }),
]);

/**
 * A case-insensitive substring of a failure message, as the document declares
 * it. Plain text rather than a regular expression, for the same reason paths
 * are not an expression language: a pattern an administrator can write is a
 * pattern that can backtrack for a minute on a hostile response.
 */
const messageFragment = z.string().trim().min(1).max(200);

/**
 * How a target that answers a refused request with `200 OK` says so in the
 * body.
 *
 * Snipe-IT is the case in point: "as long as the pipe is sound, the API
 * returns 200" — a username already taken comes back as
 * `{"status":"error","messages":{"username":["...already been taken."]}}`.
 * Read by status alone, that refused create is a SUCCESS, the run records an
 * account that does not exist, and the next run proposes creating it again.
 *
 * `at` and `equals` say which responses are failures; nothing else about the
 * body is interpreted. `messageAt` is where the target's own explanation
 * is, which is flattened, bounded and redacted before anybody sees it.
 * `conflictWhen` and `notFoundWhen` refine the classification from the
 * default `rejected` — `conflict` is what makes a run report a collision
 * rather than an unexplained refusal, and `not_found` is what the
 * missing-object contract requires of a write against an anchor that is gone.
 */
const bodyFailure = z
  .object({
    at: httpJsonPath,
    /** The value at `at` that marks a failure, compared as text. */
    equals: z.string().trim().min(1),
    messageAt: httpJsonPath.optional(),
    conflictWhen: z.array(messageFragment).max(20).default([]),
    notFoundWhen: z.array(messageFragment).max(20).default([]),
  })
  .strict();

/**
 * Which HTTP statuses mean what.
 *
 * Defaulted rather than required, because the defaults are right for almost
 * every API and a document that had to restate them would be mostly
 * boilerplate — and boilerplate is where a subtly wrong value hides. A target
 * that answers 200 with an error body in it declares `body`; see
 * `bodyFailure`.
 */
/**
 * How a target explains a refusal it answers with a `4xx`.
 *
 * Mattermost answers a taken username with `400` and
 * `{"message": "An account with that username already exists."}`. By status
 * alone that is `rejected`; `conflictWhen` makes it the `conflict` it is.
 * Applies only to a status the lists above leave as `rejected`.
 */
const errorFailure = z
  .object({
    messageAt: httpJsonPath,
    conflictWhen: z.array(messageFragment).max(20).default([]),
    notFoundWhen: z.array(messageFragment).max(20).default([]),
  })
  .strict();

export const httpFailureMap = z
  .object({
    unauthorized: z.array(z.number().int()).default([401, 403]),
    notFound: z.array(z.number().int()).default([404]),
    conflict: z.array(z.number().int()).default([409]),
    throttled: z.array(z.number().int()).default([429]),
    body: bodyFailure.optional(),
    error: errorFailure.optional(),
  })
  .default({
    unauthorized: [401, 403],
    notFound: [404],
    conflict: [409],
    throttled: [429],
  });

export const httpBaseUrl = trimmed.refine((v) => /^https?:\/\//i.test(v), {
  message: 'baseUrl must start with http:// or https://',
});

/**
 * What one request needs from a document: where, as whom, and how a refusal
 * reads. A target document and a person source document both carry it, so
 * `client.ts` serves both.
 */
export interface HttpTransportDocument {
  baseUrl: string;
  auth: z.output<typeof httpAuth>;
  headers: Record<string, string>;
  timeoutMs: number;
  allowPrivateAddresses: boolean;
  failures: z.output<typeof httpFailureMap>;
}

export const httpConnectorDocument = z
  .object({
    /** Shown in the console. What an administrator calls this integration. */
    name: trimmed,
    /**
     * The document format's version, not the target's.
     *
     * Present from the first release, and checked, so that a document written
     * against a later format is refused by name instead of being read with
     * half its meaning silently missing.
     */
    version: z.literal(1),
    baseUrl: httpBaseUrl,
    auth: httpAuth,
    /** Sent on every request. The credential never goes here. */
    headers: z.record(z.string(), z.string()).default({}),
    timeoutMs: z.number().int().positive().max(600_000).default(60_000),
    /** Mirrors `GuardedFetchOptions.allowPrivateAddresses`. */
    allowPrivateAddresses: z.boolean().default(false),
    failures: httpFailureMap,
    account: accountResource,
    /**
     * Which correlation keys this target accepts. See `httpNamingPolicy`:
     * absent means the Active Directory rule, `[a-z0-9.-]` and 20 characters,
     * because that is what every document written before this block existed
     * was generating under. `{ "allow": "email" }` is what a target that
     * matches an SSO assertion against its username wants.
     */
    naming: httpNamingPolicy.optional(),
    entitlement: entitlementResource.optional(),
    container: containerResource.optional(),
    /** Name → id lookups for account writes. See `lookupSpec`. */
    lookups: z
      .record(lookupName, lookupSpec)
      .refine((lookups) => Object.keys(lookups).length <= 10, {
        message: 'A document may declare at most 10 lookups',
      })
      .default({}),
  })
  .strict()
  .superRefine((document, ctx) => {
    // A lookup is resolved for a create, an update and their follow-ups, and
    // nowhere else. Anywhere else a reference would render as nothing on
    // every request, silently; and an undeclared one is a typo that would do
    // the same. Both are refused when the document is saved.
    const { account, entitlement } = document;
    const resolved: [string, unknown][] = [
      ['account.create', account.create],
      ['account.update', account.update],
      ...account.followUps.map((spec, index): [string, unknown] => [`account.followUps.${index}`, spec]),
    ];
    const unresolved: [string, unknown][] = [
      ['account.list', account.list],
      ['account.find', account.find],
      ['account.read', account.read],
      ['account.enable', account.enable],
      ['account.disable', account.disable],
      ['account.archive', account.archive],
      ['account.rename', account.rename],
      ['account.delete', account.delete],
      ['entitlement', entitlement],
      ['container', document.container],
      ['lookups', document.lookups],
    ];
    for (const [where, part] of resolved) {
      for (const name of lookupReferences(part)) {
        if (!Object.hasOwn(document.lookups, name)) {
          ctx.addIssue({
            code: 'custom',
            path: where.split('.'),
            message: `{{lookup.${name}}} is used here, but lookups.${name} is not declared`,
          });
        }
      }
    }
    for (const [where, part] of unresolved) {
      for (const name of lookupReferences(part)) {
        ctx.addIssue({
          code: 'custom',
          path: where.split('.'),
          message: `{{lookup.${name}}} only works in account.create, account.update and account.followUps`,
        });
      }
    }
  });

export type HttpConnectorDocument = z.input<typeof httpConnectorDocument>;
export type ResolvedHttpConnectorDocument = z.output<typeof httpConnectorDocument>;
export type ListSpec = z.output<typeof httpListSpec>;
export type WriteSpec = z.output<ReturnType<typeof writeSpec>>;
export type DeleteSpec = z.output<typeof deleteSpec>;
export type ReadOneSpec = z.output<typeof readOneSpec>;
export type BodyFailureSpec = z.output<typeof bodyFailure>;
export type FieldEquals = z.output<typeof fieldEquals>;
export type LookupSpec = z.output<typeof lookupSpec>;

/**
 * The stored configuration of one `httpJson` target.
 *
 * The document is embedded rather than referenced by name. A target that
 * pointed at a shared document would change behaviour when somebody edited
 * that document for a different target — and would do it between a preview and
 * the apply that was supposed to enact the preview.
 */
export const httpTargetConfigSchema = z.object({
  document: httpConnectorDocument,
});

export type HttpTargetConfig = z.input<typeof httpTargetConfigSchema>;
export type ResolvedHttpTargetConfig = z.output<typeof httpTargetConfigSchema>;
