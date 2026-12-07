import { z } from 'zod';
import { cronExpression } from './sync.js';

export const enforcementModeSchema = z.enum(['additive', 'authoritative']);

/**
 * Trimmed, and refused when trimming leaves nothing — the same shape, and for
 * the same reasons, as `directoryString` in `@syntra/connectors`'
 * `adTargetConfigSchema`, where the reasoning is written out.
 *
 * The two schemas have to agree on what they refuse. This one is what an
 * administrator's save is checked against and what gets STORED; the connector
 * parses the stored object again before every run. A value this accepted and
 * that refused would be a 204 on a target that then fails to parse its own
 * configuration on every run, which is the "save that reports success and
 * changed nothing" this file's `.strict()` exists to prevent, one layer down.
 */
const directoryString = z.string().trim().min(1);

/**
 * `.strict()`, and this is the object where it matters most.
 *
 * Target config is **replaced whole** rather than merged, so without it a typo
 * in a field name is dropped by Zod and the field it meant to set silently
 * reverts to its schema default. `primaryGroupExternalIds` misspelled goes
 * back to `[]`; `provenanceAttribute` misspelled goes back to `info` — and the
 * caller is told 204. An administrator narrowing a target's behaviour after an
 * incident gets a save that reports success and changed nothing.
 *
 * Note for anyone writing a test against this: in Zod, `.partial()` and
 * `.extend()` PRESERVE `unknownKeys`, so `createTargetRequestSchema.partial()`
 * is still strict. `.passthrough()` is what reverses it. A test that mutates
 * strictness must use `.passthrough()`; one that deletes `.strict()` from a
 * derived schema proves nothing, because the derivation kept it.
 */
export const targetConfigSchema = z
  .object({
    url: directoryString,
    // `plain` is absent: writes to a target require an encrypted transport
    // unconditionally, and a target that could be configured to write in the
    // clear is a target that eventually does.
    tlsMode: z.enum(['ldaps', 'starttls']),
    rejectUnauthorized: z.boolean().default(true),
    bindDn: directoryString,
    baseDn: directoryString,
    entitlementSearchBase: directoryString,
    archiveContainer: directoryString,
    provenanceAttribute: directoryString.default('info'),
    anchorAttribute: directoryString.default('objectGUID'),
    accountFilter: directoryString.default(
      '(&(objectCategory=person)(objectClass=user))',
    ),
    groupFilter: directoryString.default('(objectClass=group)'),
    primaryGroupExternalIds: z.array(directoryString).default([]),
    pageSize: z.number().int().positive().max(5000).default(1000),
    connectTimeoutMs: z.number().int().positive().max(120_000).default(10_000),
    timeoutMs: z.number().int().positive().max(600_000).default(60_000),
  })
  .strict();

/**
 * The SCIM 2.0 target's own config shape, kept in parallel with
 * `@syntra/connectors`' `scim2TargetConfigSchema` for the same reason
 * `targetConfigSchema` above is kept in parallel with `adTargetConfigSchema`:
 * this one is what an administrator's save is checked against at the outer
 * boundary, the connector's own copy parses the stored object again before
 * every run, and `.strict()` here is what turns a typo'd field name into a
 * 400 instead of a save that silently reverts that field to its default.
 */
export const scim2TargetConfigSchema = z
  .object({
    baseUrl: directoryString.refine(
      (v) => v.startsWith('http://') || v.startsWith('https://'),
      { message: 'baseUrl must start with http:// or https://' },
    ),
    userResourcePath: directoryString.default('/Users'),
    groupResourcePath: directoryString.default('/Groups'),
    pageSize: z.number().int().positive().max(1000).default(200),
    connectTimeoutMs: z.number().int().positive().max(120_000).default(10_000),
    timeoutMs: z.number().int().positive().max(600_000).default(60_000),
    allowPrivateAddresses: z.boolean().default(false),
  })
  .strict();

/**
 * The declarative connector's config: one embedded document.
 *
 * Deliberately NOT restated field by field here, unlike the two above.
 * `httpConnectorDocument` in `@syntra/connectors` is a hundred lines of nested
 * unions, and a hand-kept parallel copy of it would be wrong within a release
 * — the parallel copies above earn their keep because they are a dozen flat
 * fields each. What this schema still buys is the `.strict()` on the wrapper:
 * a body that puts anything but `document` in `config` is a 400 here, and the
 * route's own `targetConfigSchemaFor(type)` re-validation is what checks the
 * document itself, against the one definition of it that exists.
 */
export const httpTargetConfigSchema = z
  .object({ document: z.record(z.string(), z.unknown()) })
  .strict();

/**
 * The native Entra ID target's config shape, kept in parallel with
 * `@syntra/connectors`' `entraTargetConfigSchema` for the reason the two above
 * are: this is the outer boundary an administrator's save is checked against,
 * and `.strict()` here turns a typo'd key into a 400 rather than a save that
 * silently reverts that key to its default. The connector's copy is the one
 * that resolves defaults and is parsed again before every run.
 */
export const entraTargetConfigSchema = z
  .object({
    tenantId: directoryString,
    clientId: directoryString,
    /**
     * The domain a new user's userPrincipalName is completed with, e.g.
     * `contoso.com`. Lowercase host name only: no `@`, scheme or path.
     */
    userPrincipalDomain: directoryString
      .regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, {
        message:
          'userPrincipalDomain must be a lowercase domain name such as contoso.com, with no @, scheme or path',
      })
      .optional(),
    graphBaseUrl: directoryString.url().optional(),
    tokenUrl: directoryString.url().optional(),
    allowPrivateAddresses: z.boolean().optional(),
    timeoutMs: z.number().int().positive().max(600_000).optional(),
    correlationField: z
      .string()
      .regex(/^(employeeId|extensionAttribute([1-9]|1[0-5]))$/)
      .optional(),
    managedAttributes: z.array(directoryString).max(32).optional(),
    groupScope: z
      .object({
        securityEnabledOnly: z.boolean().optional(),
        includeMailEnabled: z.boolean().optional(),
      })
      .strict()
      .optional(),
    /** Grant a group directly even when it is held through a nested group. */
    requireDirectMembership: z.boolean().optional(),
  })
  .strict();

/**
 * A connector service's target config, kept in parallel with
 * `@syntra/connectors`' `remoteTargetConfigSchema`.
 *
 * No defaults here, unlike the parallel copies above, and that is load-bearing:
 * it sits FIRST in `anyTargetConfigSchema`, and a SCIM config of only
 * `baseUrl` matches it too. Without defaults the union hands such a config on
 * unchanged, and core's own schema for the real type fills in that type's
 * defaults. With them a SCIM target would be saved with this type's timeout.
 */
export const remoteTargetConfigSchema = z
  .object({
    baseUrl: directoryString.refine(
      (v) => v.startsWith('http://') || v.startsWith('https://'),
      { message: 'baseUrl must start with http:// or https://' },
    ),
    placesAccountsInContainers: z.boolean().optional(),
    pageSize: z.number().int().positive().max(1000).optional(),
    timeoutMs: z.number().int().min(1000).max(120_000).optional(),
    allowPrivateAddresses: z.boolean().optional(),
    naming: z
      .object({
        allow: z.enum(['sam', 'email']),
        maxLength: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Every `TargetSystem.type` the API accepts, kept in step with `@syntra/connectors`' `TARGET_CONNECTOR_TYPES`. */
export const targetTypeSchema = z.enum(['activeDirectory', 'scim2', 'httpJson', 'entraId', 'remote']);

/**
 * Either connector's config shape. Not a discriminated union on `type`
 * because `type` lives as a sibling field on the request body, not inside
 * `config` itself — the route layer's own re-validation via
 * `targetConfigSchemaFor(type)` in `@syntra/core` is what actually ties the
 * two together; this union exists so a mistyped field name is still a 400 at
 * this outer boundary rather than silently accepted as `unknown`.
 */
/**
 * The longest target credential. 8 KiB, not the 1 KiB a password needs: a
 * Google service-account JSON key file is about 2.4 KiB. Credential rotation
 * already accepts 16 KiB.
 */
export const TARGET_CREDENTIAL_MAX = 8192;

const anyTargetConfigSchema = z.union([
  remoteTargetConfigSchema,
  targetConfigSchema,
  scim2TargetConfigSchema,
  httpTargetConfigSchema,
  entraTargetConfigSchema,
]);

/**
 * `.strict()` on the request bodies, and it is not decoration.
 *
 * `TargetSystem.concurrency` is stored, validated and rendered, and the apply
 * loop is sequential — the setting has never done anything. It is therefore
 * deliberately ABSENT from these schemas: an API that accepts a knob which
 * changes nothing tells its caller a lie that no amount of documentation
 * unsays. Without `.strict()` Zod would silently strip it, which is the same
 * lie with a 204 on it; with `.strict()` a caller who sends it is told the
 * field is not accepted.
 *
 * The same reasoning covers every mistyped field name: a `PATCH` that saves
 * nothing must not answer 204.
 */
export const createTargetRequestSchema = z
  .object({
    name: z.string().min(1),
    type: targetTypeSchema,
    config: anyTargetConfigSchema,
    bindPassword: z.string().min(1).max(TARGET_CREDENTIAL_MAX),
    pairedDirectorySourceId: z.string().uuid().nullable().optional(),
    /**
     * The same validator Directory Sync uses, because it is the same pg-boss.
     *
     * `z.string()` accepted `0 2 * *` -- four fields, the ordinary typo --
     * which commits, audits as a success and only then throws out of
     * `boss.schedule`, leaving the stored schedule and the firing schedule
     * permanently disagreeing with a bare 500 as the only signal. The
     * direction that costs access is a target that had no schedule before:
     * the row now claims a nightly run, nothing ever fires, and because no
     * run starts there is no `consecutiveSkippedRuns` and no
     * `lastSkipReason` either -- none of the Ruling P4 signals that exist to
     * make a target which has stopped running look different from one running
     * cleanly.
     *
     * `null` clears the schedule and is how a target is made manual-only.
     * The empty string is not a third option: it is not a cron expression,
     * and `.min(1)` refuses it here rather than letting it mean `null` by
     * accident somewhere further down.
     */
    schedule: cronExpression.nullable().optional(),
    autoApply: z.boolean().optional(),
    /**
     * Confirm `rename_account` actions on this target without a person, on
     * scheduled and requested runs alike. Renames only: a re-enable, a
     * re-create or a run the guard held still waits for somebody. Off by
     * default, because a rename changes the name people sign in with.
     */
    autoConfirmRenames: z.boolean().optional(),
    enabled: z.boolean().optional(),
    enforcementMode: enforcementModeSchema.optional(),
  })
  .strict();
export type CreateTargetRequest = z.input<typeof createTargetRequestSchema>;

export const ladderSchema = z
  .object({
    entitlementRevocationDelayDays: z.number().int().min(0).max(3650).optional(),
    disableGraceDays: z.number().int().min(0).max(3650).optional(),
    archiveAfterDays: z.number().int().min(0).max(3650).nullable().optional(),
    /**
     * Delete a leaver's disabled account this many days after departure.
     * `null` is never. Active Directory, Entra ID, a REST API target whose
     * document declares `account.delete`, and a connector service target with
     * `deleteAccounts` on (422 otherwise); at or after
     * `disableGraceDays` and `archiveAfterDays`.
     */
    deleteAfterDays: z.number().int().min(0).max(3650).nullable().optional(),
    reenableWithoutConfirmationDays: z.number().int().min(0).max(3650).optional(),
    renameEnabled: z.boolean().optional(),
  })
  .strict();

export const thresholdsSchema = z
  .object({
    createAccountThresholdPercent: z.number().int().min(0).max(100).optional(),
    disableAccountThresholdPercent: z.number().int().min(0).max(100).optional(),
    archiveAccountThresholdPercent: z.number().int().min(0).max(100).optional(),
    deleteAccountThresholdPercent: z.number().int().min(0).max(100).optional(),
    revokeEntitlementThresholdPercent: z.number().int().min(0).max(100).optional(),
    deactivateSyntraUserThresholdPercent: z.number().int().min(0).max(100).optional(),
    perEntitlementThresholdPercent: z.number().int().min(0).max(100).optional(),
    personPopulationDropPercent: z.number().int().min(0).max(100).optional(),
    /**
     * An absolute COUNT, which is why its bound is 1000 rather than 100 and
     * its name carries no `Percent`.
     *
     * Containers have no population to be a share of, so this axis is a cap.
     * Zero is permitted and means no run may create a container at all.
     */
    maxContainerCreatesPerRun: z.number().int().min(0).max(1000).optional(),
  })
  .strict();

export const updateTargetRequestSchema = createTargetRequestSchema
  .partial()
  .extend({
    ladder: ladderSchema.optional(),
    thresholds: thresholdsSchema.optional(),
    preHireDays: z.number().int().min(0).max(365).optional(),
    maxAttempts: z.number().int().min(1).max(10).optional(),
    maintenanceWindow: z.object({
      enabled: z.boolean(),
      days: z.array(z.number().int().min(0).max(6)).min(1).max(7).refine((days) => new Set(days).size === days.length, 'days must be unique'),
      startMinute: z.number().int().min(0).max(1439),
      durationMinutes: z.number().int().min(1).max(1440),
    }).strict().optional(),
    /**
     * Mirror the org-unit tree as OUs: every active unit is placed at a DN
     * derived from its ancestor path, and a run creates and moves the OUs.
     * Refused (422 `mirror-unsupported`) for a target that does not place
     * accounts in containers. Turning it on writes nothing to the directory.
     */
    mirrorOrgUnits: z.boolean().optional(),
    /**
     * Where the mirrored tree hangs. Null or blank means the target's base DN;
     * anything else must sit below it (422 `invalid-org-unit-root`).
     */
    orgUnitRootDn: z.string().max(1024).nullable().optional(),
    /**
     * Push a person's new Syntra password to their account on this target
     * whenever it is set. Active Directory and Entra ID only (422
     * `sync-password-unsupported`). The bind needs the target's reset right.
     */
    syncPassword: z.boolean().optional(),
  })
  .strict();
export type UpdateTargetRequest = z.input<typeof updateTargetRequestSchema>;

export const testTargetRequestSchema = z
  .object({
    type: targetTypeSchema,
    config: anyTargetConfigSchema,
    bindPassword: z.string().min(1).max(TARGET_CREDENTIAL_MAX).optional(),
    borrowFromTargetId: z.string().uuid().optional(),
  })
  .strict();

/**
 * How deeply a condition arriving over HTTP may nest, and how many nodes it
 * may hold.
 *
 * These are the numbers `businessRuleSchema` in `@syntra/core` enforces at the
 * write boundary, and they live HERE because this is the outer boundary:
 * `@syntra/core` depends on `@syntra/contracts`, so core imports them rather
 * than restating them. Two copies of a cap that must agree is a cap that
 * eventually does not — and the dangerous direction is silent, because a
 * looser edge simply lets the deep body through to the recursive parser it was
 * meant to keep it away from.
 *
 * Both numbers are far above any rule a person writes. A condition twelve
 * levels deep is already unreadable; a hundred nodes is already a rule that
 * wants to be several.
 */
export const MAX_CONDITION_DEPTH = 32;
export const MAX_CONDITION_NODES = 512;

/**
 * Walks a raw condition **iteratively**, before any recursive schema sees it.
 *
 * An explicit stack rather than recursion, because a recursive bounds check
 * overflows on exactly the input it exists to refuse — which would make the
 * check the vulnerability. Nothing here parses or trusts the shape; it only
 * follows the three keys that nest.
 */
export function conditionBoundsProblem(raw: unknown): string | null {
  const stack: { node: unknown; depth: number }[] = [{ node: raw, depth: 1 }];
  let nodes = 0;

  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (node === null || typeof node !== 'object') continue;

    nodes += 1;
    if (nodes > MAX_CONDITION_NODES) {
      return `a condition may hold at most ${MAX_CONDITION_NODES} nodes`;
    }
    if (depth > MAX_CONDITION_DEPTH) {
      return `a condition may nest at most ${MAX_CONDITION_DEPTH} levels deep`;
    }

    const record = node as Record<string, unknown>;
    for (const key of ['all', 'any'] as const) {
      const children = record[key];
      if (Array.isArray(children)) {
        for (const child of children) stack.push({ node: child, depth: depth + 1 });
      }
    }
    if ('not' in record) stack.push({ node: record.not, depth: depth + 1 });
  }

  return null;
}

/**
 * The recursive transport shape. Unbounded on its own, which is why nothing
 * exports it: {@link conditionRequestSchema} is the bounded wrapper and is the
 * only thing a route may parse with.
 */
const unboundedConditionRequestSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(unboundedConditionRequestSchema) }).strict(),
    z.object({ any: z.array(unboundedConditionRequestSchema) }).strict(),
    z.object({ not: unboundedConditionRequestSchema }).strict(),
    z.record(z.string(), z.unknown()),
  ]),
);

/**
 * The TRANSPORT shape of a condition, and deliberately not the real one.
 *
 * `@syntra/contracts` cannot import the closed field and operator sets from
 * `@syntra/core` without inverting the dependency, so the leaf falls back to
 * an open record here. That makes this schema a shape check and a bounds check
 * and nothing more: a leaf naming `contract.salary`, or `op: 'regex'`, parses
 * cleanly.
 *
 * **Every route that touches a condition therefore re-parses it with
 * `boundedConditionSchema` from `@syntra/core` before evaluating or storing
 * it.** Without that second parse, `evaluateCondition` falls through both of
 * its switches on a malformed leaf and returns `undefined`, which `.some()`
 * reads as false: the rule previews as "matches 0 persons", which is
 * indistinguishable from a correctly narrow rule, and it gets saved.
 *
 * ## The bounds are applied HERE, not only behind this schema
 *
 * Core's `businessRuleSchema` caps depth and node count too — but core's cap
 * runs *after* this parser, and this parser is the recursive one. A 20,000-deep
 * body would blow the stack inside the `z.lazy` above and come back as a bare
 * 500 from a body the caller chose the size of, on the one endpoint an
 * administrator uses to fix rules. A cap that sits behind the parser it is
 * meant to protect is not a cap, so the same iterative walk runs first here.
 *
 * `z.preprocess` runs BEFORE the wrapped schema and `fatal: true` stops the
 * pipeline there, so an over-deep condition is refused without the recursive
 * schema ever being entered.
 */
export const conditionRequestSchema: z.ZodType<unknown> = z.preprocess(
  (raw, ctx) => {
    const problem = conditionBoundsProblem(raw);
    if (problem !== null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, fatal: true });
      return z.NEVER;
    }
    return raw;
  },
  unboundedConditionRequestSchema,
);

export const businessRuleRequestSchema = z
  .object({
    id: z.string().uuid().optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    condition: conditionRequestSchema,
    grantsAccount: z.boolean(),
    enabled: z.boolean(),
    entitlementIds: z.array(z.string().uuid()),
  })
  .strict();
export type BusinessRuleRequest = z.input<typeof businessRuleRequestSchema>;

export const accountProfileRequestSchema = z
  .object({
    correlationKeyTemplate: z.string().min(1),
    uniquenessStrategy: z.literal('numericSuffix').default('numericSuffix'),
    maxUniquenessAttempts: z.number().int().positive().max(200),
    containerTemplate: z.string().min(1),
    fallbackContainer: z.string().min(1),
    attributeTemplates: z.record(z.string(), z.string()),
    initialPasswordPolicy: z.record(z.string(), z.unknown()),
    initialPasswordDelivery: z.enum(['manager', 'personalEmail', 'vaultOnly']),
    // Optional on the wire; the profile write boundary defaults it to true.
    requirePasswordChangeAtFirstSignIn: z.boolean().optional(),
    sensitiveApprovalReason: z.string().trim().min(20).max(1000).optional(),
  })
  .strict();
export type AccountProfileRequest = z.input<typeof accountProfileRequestSchema>;

export const applyRunRequestSchema = z
  .object({
    /** Action ids to apply. Omitted, every proposed action is applied. */
    only: z.array(z.string().uuid()).optional(),
    /** Required to apply a blocked run, or any action needing confirmation. */
    confirm: z.boolean().default(false),
    /** Explicit, reasoned exception for leaver-only actions outside the target window. */
    maintenanceOverrideReason: z.string().trim().min(10).max(500).optional(),
  })
  .strict();
export type ApplyRunRequest = z.input<typeof applyRunRequestSchema>;

/**
 * Approving one held action of a finished run, so the next run applies it.
 *
 * `confirm: true`, required and literal, mirroring what confirming a run
 * demands of its caller: the body is the deliberate act, and a request that
 * omits it is refused rather than read as consent.
 */
export const approveHeldActionRequestSchema = z
  .object({
    confirm: z.literal(true),
  })
  .strict();
export type ApproveHeldActionRequest = z.input<typeof approveHeldActionRequestSchema>;

export const acknowledgeDriftRequestSchema = z
  .object({
    status: z.enum(['acknowledged', 'resolved']),
  })
  .strict();

/**
 * Moving one person's account to a container somebody chose.
 *
 * `reason` is required and non-blank, deliberately. This row is what stops the
 * planner putting the account back, so it is a standing disagreement with the
 * placement rule — and "who moved this and why" is the only question anybody
 * asks about an account that is not where the rule says it should be. A
 * reason nobody had to give is a reason nobody gives.
 */
export const movePlacementRequest = z
  .object({
    container: z.string().trim().min(1).max(1024),
    reason: z.string().trim().min(1).max(512),
  })
  .strict();

/**
 * Adopting a conflicted account.
 *
 * `reason` is required for the same argument as a manual move: the record is
 * the only thing standing where a technical safeguard used to. Provenance
 * answers "did Syntra make this?"; nothing can answer that for an adopted
 * object, so what replaces it is a named human and their stated reason.
 *
 * `ifNoCandidate` defaults to refusing. An object outside the base DN and one
 * since deleted look identical from a base-scoped read and need opposite
 * treatments, and only the administrator can tell them apart.
 */
export const adoptAccountRequest = z
  .object({
    reason: z.string().trim().min(1).max(512),
    ifNoCandidate: z.enum(['refuse', 'reset']).default('refuse'),
  })
  .strict();

export const adoptionCandidateResponse = z.object({
  anchor: z.string(),
  dn: z.string(),
  attributes: z.record(z.string(), z.array(z.string())),
  /** The account's own name at the target. */
  correlationKey: z.string(),
  /** `email` when found by the person's business email rather than by name. */
  matchedBy: z.enum(['name', 'email']),
});

/**
 * Adopting every conflicted account on a target at once. Each entry is a
 * person and the object the administrator saw for them in the preview; one
 * whose candidate has changed since is not adopted.
 */
export const adoptConflictsRequest = z
  .object({
    reason: z.string().trim().min(1).max(512),
    adoptions: z
      .array(z.object({ personId: z.string().uuid(), anchor: z.string().min(1) }).strict())
      .min(1)
      .max(1000),
  })
  .strict();

export const conflictAdoptionPreviewResponse = z.object({
  accounts: z.array(
    z.object({
      personId: z.string().uuid(),
      givenName: z.string(),
      familyName: z.string(),
      businessEmail: z.string().nullable(),
      correlationKey: z.string(),
      candidate: adoptionCandidateResponse.nullable(),
    }),
  ),
});

export const adoptConflictsResponse = z.object({
  results: z.array(
    z.object({
      personId: z.string().uuid(),
      adopted: z.boolean(),
      anchor: z.string().nullable(),
      message: z.string().nullable(),
    }),
  ),
});

export type AdoptAccountRequest = z.input<typeof adoptAccountRequest>;
export type AdoptConflictsRequest = z.input<typeof adoptConflictsRequest>;
export type ConflictAdoptionPreviewResponse = z.infer<typeof conflictAdoptionPreviewResponse>;
export type AdoptConflictsResponse = z.infer<typeof adoptConflictsResponse>;
export type AdoptionCandidateResponse = z.infer<typeof adoptionCandidateResponse>;

export const placementResponse = z.object({
  personId: z.string().uuid(),
  targetSystemId: z.string().uuid(),
  container: z.string(),
  reason: z.string(),
  movedByUserId: z.string().uuid().nullable(),
  updatedAt: z.string(),
});

export const containerListResponse = z.object({
  containers: z.array(z.string()),
});

/**
 * Leaving one person out of one target, and including them again.
 *
 * `reason` is required both ways, for the argument a manual move makes: the
 * row overrides every business rule for as long as it stands, and "who left
 * this person out and why" is the only question anybody asks about it.
 */
export const addTargetExclusionRequest = z
  .object({
    personId: z.string().uuid(),
    reason: z.string().trim().min(1).max(512),
  })
  .strict();

export const removeTargetExclusionRequest = z
  .object({
    reason: z.string().trim().min(1).max(512),
  })
  .strict();

export const targetExclusionResponse = z.object({
  targetSystemId: z.string().uuid(),
  targetName: z.string(),
  personId: z.string().uuid(),
  personName: z.string(),
  businessEmail: z.string().nullable(),
  reason: z.string(),
  createdByUserId: z.string().uuid().nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  /** `Left out of this target by Jane Doe on 3 Oct 2026: <reason>.` */
  message: z.string(),
});

export const targetExclusionListResponse = z.object({
  exclusions: z.array(targetExclusionResponse),
});

export type AddTargetExclusionRequest = z.infer<typeof addTargetExclusionRequest>;
export type RemoveTargetExclusionRequest = z.infer<typeof removeTargetExclusionRequest>;
export type TargetExclusionResponse = z.infer<typeof targetExclusionResponse>;

export type MovePlacementRequest = z.infer<typeof movePlacementRequest>;
export type PlacementResponse = z.infer<typeof placementResponse>;

/**
 * Materialising an org unit against one target.
 *
 * The DN is typed by an administrator rather than chosen from a list, because
 * the container usually does not exist yet -- that is the point of the
 * request. It is validated against the target's base DN on the way in.
 */
/**
 * The target page's preview of a mirrored tree. `rootDn` previews a root that
 * has not been saved yet; absent, the saved one (or the base DN) is used.
 */
export const orgUnitMirrorPreviewQuery = z
  .object({ rootDn: z.string().max(1024).optional() })
  .strict();

export const materialiseOrgUnitRequest = z
  .object({
    targetSystemId: z.string().uuid(),
    dn: z.string().min(1).max(1024),
  })
  .strict();

/**
 * A connector document to check without saving it. The document itself is
 * validated by `@syntra/connectors`; this is only the envelope.
 */
export const validateConnectorDocumentRequest = z.object({ document: z.unknown() }).strict();
