import { validateContainerDn } from './org-unit-container-service.js';
import { baseDnOf, targetPlacesAccountsInContainers } from './org-unit-mirror.js';
import { withTenant, type TenantClient } from '@syntra/db';
import {
  correlationKeyPolicyFor,
  targetConnectorFor,
  targetConfigSchemaFor,
  forgetAccessTokens,
  forgetEntraTokens,
  TARGET_CONNECTOR_TYPES,
  PASSWORD_SYNC_TARGET_TYPES,
  MIN_SECRET_LENGTH,
  targetConnectorCapabilities,
  capabilitiesForTarget,
  type ConnectionResult,
} from '@syntra/connectors';
import { z } from 'zod';
import {
  MAX_CONDITION_DEPTH,
  MAX_CONDITION_NODES,
  TARGET_CREDENTIAL_MAX,
  conditionBoundsProblem,
  cronExpression,
} from '@syntra/contracts';
import { currentTenant } from '../tenant-context.js';
import { assertSavableTargetConfig } from './target-document.js';
import { recordEvent } from '../audit/audit-service.js';
import { recordConnectorCredentialChanged } from '../audit/credential-events.js';
import { deleteSecret, getSecret, putSecret } from '../vault/vault-service.js';
import type { MasterKeyProvider } from '../vault/master-key.js';
import type { Scheduler } from '../jobs/scheduler.js';
import { conditionSchema, type Condition } from './condition.js';
import { applyTargetSchedule, removeTargetSchedule } from './jobs.js';
import type { GuardThresholds } from './guard.js';
import type { LadderSettings } from './types.js';
import {
  EmailDomainNotVerifiedError,
  assertTargetDomainsVerified,
  entraUpnDomain,
  isAddressAttribute,
  unverifiedTemplateDomains,
  verifiedEmailDomains,
} from '../tenant/email-domains.js';

const secretNameFor = (targetId: string) => `target/${targetId}/bind`;

/**
 * Named errors rather than `findUniqueOrThrow`.
 *
 * Prisma's P2025 reads "An operation failed because it depends on one or more
 * records that were required but not found" and names neither the table nor
 * the id — so it is indistinguishable from the foreign-key violation that
 * happens two statements later when the check is dropped, and a test asserting
 * `rejects.toThrow()` cannot tell the check from its absence. That is the
 * "fixture cannot distinguish pass from fail" shape, moved into the error.
 */
export class TargetNotFoundError extends Error {
  constructor(readonly targetId: string) {
    super(`no such target system: ${targetId}`);
    this.name = 'TargetNotFoundError';
  }
}

export class BusinessRuleNotFoundError extends Error {
  constructor(readonly ruleId: string) {
    super(`no such business rule: ${ruleId}`);
    this.name = 'BusinessRuleNotFoundError';
  }
}

/**
 * A pairing that names a directory source this tenant does not have.
 *
 * `pairedDirectorySourceId` used to be validated as "is a uuid" and nothing
 * more, and every reader of it — `claimSyntraUsers`, `enqueuePairedSync`, the
 * run summary's `pairedDirectorySource` flag — asks only whether it is
 * non-null. A well-formed uuid that names nothing therefore passed the gate
 * that exists to fail closed, claimed zero logins, reported the same summary a
 * healthy target reports, and left every leaver on the target holding their
 * Syntra login. Non-null and valid are different questions.
 *
 * The foreign key added in 20260822000000_target_paired_source_fk is the
 * backstop; this read is what turns a mistyped id into a message. It is also
 * the only half of the pair that can enforce the *tenant*: the key references
 * `DirectorySource(id)` alone, so another tenant's source satisfies it, while
 * this read runs under the bound tenant's row-level security and cannot see
 * one. The distinction is not a refinement — a cross-tenant pairing is a target
 * whose inward status propagation reads somebody else's directory.
 */
export class PairedDirectorySourceNotFoundError extends Error {
  constructor(readonly sourceId: string) {
    super(`no such directory source to pair with: ${sourceId}`);
    this.name = 'PairedDirectorySourceNotFoundError';
  }
}

export class DriftFindingNotFoundError extends Error {
  constructor(readonly findingId: string) {
    super(`no such drift finding: ${findingId}`);
    this.name = 'DriftFindingNotFoundError';
  }
}

/**
 * A rule edited through the wrong target's endpoint, or naming an entitlement
 * another target owns.
 *
 * Both are the caller naming something that exists and is not theirs to name
 * here, which is a 400 and not a 500. They were plain `Error`s, and a plain
 * `Error` out of a service reaches the API's error handler as an unhandled
 * fault: the response is a bare 500 with no detail, so an administrator who
 * picked a group from the wrong list is told the server broke. The message
 * is unchanged, so every existing test that matches on it still matches.
 */
export class ProvisionOwnershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProvisionOwnershipError';
  }
}

/**
 * Every `type` this service can honestly store — read from the connector
 * registry (`@syntra/connectors`) rather than restated here, so a third
 * connector is one entry in `registry.ts` and needs no change in this file.
 */
const TARGET_TYPES = TARGET_CONNECTOR_TYPES;

const ENFORCEMENT_MODES = ['additive', 'authoritative'] as const;
export type EnforcementModeInput = (typeof ENFORCEMENT_MODES)[number];

export interface CreateTargetInput {
  name: string;
  type: string;
  config: unknown;
  bindPassword: string;
  pairedDirectorySourceId?: string | null;
  schedule?: string | null;
  autoApply?: boolean;
  /** Confirm `rename_account` actions by this setting, and nothing else. */
  autoConfirmRenames?: boolean;
  enabled?: boolean;
  enforcementMode?: 'additive' | 'authoritative';
}

/**
 * The scalar half of a create, validated rather than trusted.
 *
 * The route layer parses its own request body, but this function is exported
 * from `@syntra/core` and is reachable from a job, a script or a test with
 * whatever a caller assembled. `name` is `@@unique([tenantId, name])` and a
 * blank one is a row nobody can name; `enforcementMode` reaching the column
 * misspelled is worse than a rejection, because `reconcile.ts` compares it
 * against the literal `'authoritative'` and every other string silently
 * behaves as `additive` — the mode an administrator did not choose, displayed
 * back to them as the mode they typed.
 */
const createScalarsSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.enum(TARGET_TYPES),
  bindPassword: z.string().min(1),
  pairedDirectorySourceId: z.string().uuid().nullable().optional(),
  /**
   * Directory Sync's validator, imported rather than restated.
   *
   * `z.string().max(200)` accepted any string at all, so a malformed cron
   * expression committed to the row and audited as a success, and only then
   * threw out of `applyTargetSchedule` -- after `withTenant` had returned,
   * so on a create the target and its vault entry exist, the caller gets a
   * 500 and never learns the id, and the retry hits
   * `@@unique([tenantId, name])`. Parsed exactly the way pg-boss parses it
   * (same library, same `tz`, same `strict`), so this accepts precisely what
   * the scheduler accepts. The bound drops from 200 to the shared 128, which
   * no cron expression comes near.
   */
  schedule: cronExpression.nullable().optional(),
  autoApply: z.boolean().optional(),
  autoConfirmRenames: z.boolean().optional(),
  enabled: z.boolean().optional(),
  enforcementMode: z.enum(ENFORCEMENT_MODES).optional(),
});

/**
 * The eight threshold columns, named explicitly.
 *
 * `updateTarget` picks from this rather than spreading `input.thresholds` into
 * Prisma's `data`: a spread makes any extra key a Prisma error at run time
 * rather than a validation failure, and it turns the shape of the request body
 * into the shape of the write. Seven names in one place is also what makes the
 * correspondence with `GuardThresholds` and `thresholdsSchema` checkable by
 * reading.
 */
const THRESHOLD_FIELDS = [
  'createAccountThresholdPercent',
  'disableAccountThresholdPercent',
  'archiveAccountThresholdPercent',
  'deleteAccountThresholdPercent',
  'revokeEntitlementThresholdPercent',
  'deactivateSyntraUserThresholdPercent',
  'perEntitlementThresholdPercent',
  'personPopulationDropPercent',
] as const;

/**
 * Guard settings that are COUNTS rather than percentages.
 *
 * Split from `THRESHOLD_FIELDS` because that list's whole purpose is that
 * every member is validated `0..100` and backed by
 * `target_system_thresholds_are_percent`. A cap is neither: containers have no
 * population to be a share of, so `maxContainerCreatesPerRun` is a count, and
 * folding it into the percent list would have capped it at 100 for a reason
 * that does not apply and asserted a database constraint it does not carry.
 *
 * The two lists together are still exactly `keyof GuardThresholds`, asserted
 * below, so a new guard setting cannot arrive here unvalidated whichever kind
 * it is.
 */
const COUNT_FIELDS = ['maxContainerCreatesPerRun'] as const;

/**
 * The seven thresholds, as percentages.
 *
 * `target_system_thresholds_are_percent` says the same thing in the database,
 * and that constraint is the backstop rather than the check: a violated CHECK
 * is a 500 with a constraint name in it, and this is the message. It matters
 * more here than it looks, because Ruling P25 made a threshold that is not a
 * comparable percentage a **non-confirmable refusal** in the guard — so a
 * value that slips past this line does not misbehave quietly, it blocks every
 * run against that target until somebody edits the row by hand.
 *
 * The keys are `THRESHOLD_FIELDS`, checked against `GuardThresholds` below, so
 * the three lists cannot drift apart without the compiler saying so.
 */
export const provisionThresholdsSchema = z
  .object(
    Object.fromEntries(
      THRESHOLD_FIELDS.map((field) => [
        field,
        z.number().int().min(0).max(100).optional(),
      ]),
    ) as {
      [K in (typeof THRESHOLD_FIELDS)[number]]: z.ZodOptional<z.ZodNumber>;
    },
  )
  .extend(
    Object.fromEntries(
      // Capped at 1000 rather than 100: the ceiling is "obviously a mistake",
      // not "a percentage". Zero is permitted and means no container may be
      // created by a run at all, which is a coherent thing to want.
      COUNT_FIELDS.map((field) => [field, z.number().int().min(0).max(1000).optional()]),
    ) as {
      [K in (typeof COUNT_FIELDS)[number]]: z.ZodOptional<z.ZodNumber>;
    },
  )
  .strict();

/**
 * `THRESHOLD_FIELDS` is exactly the key set of `GuardThresholds`, checked at
 * compile time rather than by reading two lists side by side.
 *
 * Ruling P21's lesson applies in reverse here: an annotation that merely
 * *declares* a correspondence checks nothing, so this is a mutual
 * assignability assertion between the two key sets, which does. Add a
 * threshold to the guard and forget this file and it fails here, rather than
 * at the far end of a threshold an administrator can set and nothing reads.
 */
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _thresholdFieldsMatchGuard: MutuallyAssignable<
  (typeof THRESHOLD_FIELDS)[number] | (typeof COUNT_FIELDS)[number],
  keyof GuardThresholds
> = true;
void _thresholdFieldsMatchGuard;

function pickThresholds(
  thresholds: Partial<GuardThresholds> | undefined,
): Partial<Record<keyof GuardThresholds, number>> {
  if (thresholds === undefined) return {};
  const parsed = provisionThresholdsSchema.parse(thresholds);
  const picked: Partial<Record<keyof GuardThresholds, number>> = {};
  for (const field of [...THRESHOLD_FIELDS, ...COUNT_FIELDS]) {
    const value = parsed[field];
    if (value !== undefined) picked[field] = value;
  }
  return picked;
}

/** The ladder and the three run settings that have no CHECK behind them. */
const ladderInputSchema = z
  .object({
    entitlementRevocationDelayDays: z.number().int().min(0).max(3650).optional(),
    disableGraceDays: z.number().int().min(0).max(3650).optional(),
    archiveAfterDays: z.number().int().min(0).max(3650).nullable().optional(),
    deleteAfterDays: z.number().int().min(0).max(3650).nullable().optional(),
    reenableWithoutConfirmationDays: z.number().int().min(0).max(3650).optional(),
    renameEnabled: z.boolean().optional(),
  })
  .strict();

/**
 * Types whose delete is declared per target: by the connector document's
 * `account.delete`, or by a connector service target's `deleteAccounts`.
 */
const DELETE_DECLARED_PER_TARGET = new Set(['httpJson', 'remote']);

/**
 * `deleteAfterDays` for a new target: 30 where the connector type always
 * deletes, null (never) everywhere else. A document or service target that
 * declares a delete still starts at never: an administrator sets the days.
 */
export function defaultDeleteAfterDays(type: string): number | null {
  return targetConnectorCapabilities(type).deleteAccount && !DELETE_DECLARED_PER_TARGET.has(type)
    ? 30
    : null;
}

const runSettingsSchema = z
  .object({
    preHireDays: z.number().int().min(0).max(365).optional(),
    // Zero attempts is an action that is never tried and never fails, which
    // reads on the review screen as a run that did nothing for no reason.
    maxAttempts: z.number().int().min(1).max(10).optional(),
    // Zero concurrency is a run that makes no progress; an unbounded one is a
    // directory controller taking the whole plan at once.
    concurrency: z.number().int().min(1).max(32).optional(),
  })
  .strict();

/**
 * A ladder whose rungs are out of order, with a code the API turns into a
 * problem type and the console can put against the field that caused it.
 *
 * The same shape as `ProductConfigurationError` and `WorkflowConfigurationError`
 * elsewhere in core, and for the same reason.
 */
export class LadderConfigurationError extends Error {
  constructor(
    readonly code: string,
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'LadderConfigurationError';
  }
}

/**
 * A connector service's shared secret is a signing key, and both ends refuse
 * one shorter than `MIN_SECRET_LENGTH`. Refused at save, beside the field,
 * rather than on every write of the first run.
 */
export function assertCredentialShape(type: string, credential: string | undefined): void {
  if (type === 'remote' && credential !== undefined && credential.length < MIN_SECRET_LENGTH) {
    throw new LadderConfigurationError(
      'short-shared-secret',
      'bindPassword',
      `Shared secret is shorter than ${MIN_SECRET_LENGTH} characters.`,
    );
  }
}

const httpsUrl = z.string().startsWith('https://', 'Use an https:// URL.');
const serviceUrlOverHttps = z.object({ config: z.object({ baseUrl: httpsUrl }) });

/**
 * The URL branches of the `target_system_encrypted_transport` CHECK, run on
 * the parsed config before the write, so an http:// URL is a 400 on
 * `config.baseUrl` instead of a constraint violation. The connector schemas
 * accept http:// because a connection test may reach a local service; a saved
 * target may not. `startsWith` is case-sensitive, like the constraint's LIKE.
 * Active Directory and Entra ID are held to their transport by their schemas.
 */
const ENCRYPTED_TRANSPORT: Partial<Record<string, z.ZodType>> = {
  scim2: serviceUrlOverHttps,
  remote: serviceUrlOverHttps,
  httpJson: z.object({ config: z.object({ document: z.object({ baseUrl: httpsUrl }) }) }),
};

function assertEncryptedTransport(type: string, config: Record<string, unknown>): void {
  ENCRYPTED_TRANSPORT[type]?.parse({ config });
}

/**
 * Validates the ladder before it reaches the database.
 *
 * The CHECK constraint is the backstop; this is the message. An account whose
 * entitlements were stripped a week before it was disabled belongs to somebody
 * who is still employed as far as the directory is concerned and cannot do
 * anything.
 *
 * A BARE `Error` HERE MEANT THE MESSAGE NEVER ARRIVED. Fastify has no reason
 * to treat one as anything but a fault, so a caller who set the rungs in the
 * wrong order got a 500 with an empty problem body -- while the server held,
 * and logged, the exact sentence explaining what was wrong. The whole point of
 * this function is the message, and it was the one thing that did not escape.
 */
export function assertLadder(ladder: {
  entitlementRevocationDelayDays: number;
  disableGraceDays: number;
  archiveAfterDays: number | null;
  deleteAfterDays?: number | null;
  /** The target's type, for whether its connector can delete at all. */
  type?: string;
  /**
   * The target's configuration, for a type whose delete is declared per
   * target (`account.delete` in a connector document, `deleteAccounts` on a
   * connector service).
   */
  config?: unknown;
}): void {
  if (ladder.entitlementRevocationDelayDays > ladder.disableGraceDays) {
    throw new LadderConfigurationError(
      'ladder-revocation-after-disable',
      'ladder.entitlementRevocationDelayDays',
      'entitlement revocations cannot be delayed past the disable',
    );
  }
  if (
    ladder.archiveAfterDays !== null &&
    ladder.archiveAfterDays <= ladder.disableGraceDays
  ) {
    throw new LadderConfigurationError(
      'ladder-archive-not-after-disable',
      'ladder.archiveAfterDays',
      'the archive must fall strictly after the disable',
    );
  }
  const deleteAfterDays = ladder.deleteAfterDays ?? null;
  if (deleteAfterDays === null) return;
  if (ladder.type !== undefined && !targetConnectorCapabilities(ladder.type).deleteAccount) {
    throw new LadderConfigurationError(
      'ladder-delete-unsupported',
      'ladder.deleteAfterDays',
      'Delete accounts after N days inactive is not available for this target type. Leave it empty.',
    );
  }
  if (
    ladder.type !== undefined &&
    DELETE_DECLARED_PER_TARGET.has(ladder.type) &&
    !capabilitiesForTarget(ladder.type, ladder.config).deleteAccount
  ) {
    throw new LadderConfigurationError(
      'ladder-delete-undeclared',
      'ladder.deleteAfterDays',
      ladder.type === 'remote'
        ? 'Delete accounts after N days inactive needs Delete accounts turned on for this connector service. Leave it empty.'
        : 'Delete accounts after N days inactive needs a delete operation and a readable enabled state in the connector document. Leave it empty.',
    );
  }
  if (deleteAfterDays < ladder.disableGraceDays) {
    throw new LadderConfigurationError(
      'ladder-delete-before-disable',
      'ladder.deleteAfterDays',
      `Delete accounts after N days inactive must be at least ${ladder.disableGraceDays}, the disable grace days.`,
    );
  }
  if (ladder.archiveAfterDays !== null && deleteAfterDays < ladder.archiveAfterDays) {
    throw new LadderConfigurationError(
      'ladder-delete-before-archive',
      'ladder.deleteAfterDays',
      `Delete accounts after N days inactive must be at least ${ladder.archiveAfterDays}, the archive days.`,
    );
  }
}

/**
 * Refuses a pairing that names no directory source this tenant can see.
 *
 * Run inside the writing transaction, so what is checked is what is written
 * against rather than what was true a moment earlier; the foreign key catches
 * the source deleted in the remaining gap. `undefined` means the caller said
 * nothing about the pairing and `null` means they cleared it — neither names
 * anything, so neither is read.
 */
async function assertPairedSourceExists(
  tx: TenantClient,
  sourceId: string | null | undefined,
): Promise<void> {
  if (sourceId === undefined || sourceId === null) return;
  const source = await tx.directorySource.findUnique({ where: { id: sourceId } });
  if (!source) throw new PairedDirectorySourceNotFoundError(sourceId);
}

export async function createTarget(
  tenantId: string,
  provider: MasterKeyProvider,
  actorUserId: string | null,
  input: CreateTargetInput,
  scheduler?: Scheduler,
): Promise<{ id: string }> {
  // Parsed outside the transaction. A schema failure is a validation error,
  // not a rolled-back write. Scalars first: the config schema to parse
  // against depends on `scalars.type`.
  const scalars = createScalarsSchema.parse(input);
  const config = targetConfigSchemaFor(scalars.type).parse(input.config) as Record<string, unknown>;
  assertEncryptedTransport(scalars.type, config);
  assertSavableTargetConfig(scalars.type, config);
  assertCredentialShape(scalars.type, scalars.bindPassword);

  const created = await withTenant(tenantId, async (tx) => {
    const bound = await currentTenant(tx);
    await assertPairedSourceExists(tx, scalars.pairedDirectorySourceId);
    assertTargetDomainsVerified(scalars.type, config, await verifiedEmailDomains(tx));
    const target = await tx.targetSystem.create({
      data: {
        tenantId: bound,
        name: scalars.name,
        type: scalars.type,
        // `as never`: `config` is `Record<string, unknown>` now that it is
        // resolved from whichever connector's schema `scalars.type` names,
        // and TypeScript never gives an implicit index signature to that, so
        // it is not structurally provable as `Prisma.InputJsonValue` (Global
        // Constraint 21). The repository's convention for exactly this shape.
        config: config as never,
        // Replaced immediately below, once the id exists.
        secretName: 'pending',
        pairedDirectorySourceId: scalars.pairedDirectorySourceId ?? null,
        schedule: scalars.schedule ?? null,
        autoApply: scalars.autoApply ?? false,
        autoConfirmRenames: scalars.autoConfirmRenames ?? false,
        enabled: scalars.enabled ?? true,
        enforcementMode: scalars.enforcementMode ?? 'additive',
        deleteAfterDays: defaultDeleteAfterDays(scalars.type),
      },
    });

    const secretName = secretNameFor(target.id);
    await putSecret(tx, provider, secretName, scalars.bindPassword);
    await tx.targetSystem.update({ where: { id: target.id }, data: { secretName } });

    // The audit event and the mutation in one transaction.
    await recordEvent(tx, {
      actorUserId,
      action: 'provision.target.create',
      targetType: 'TargetSystem',
      targetId: target.id,
      outcome: 'success',
      sourceIp: null,
      payload: {
        name: scalars.name,
        type: scalars.type,
        // The transport fields are Active-Directory-specific; every other
        // connector's own config shape is different, so they are included
        // only when they mean something.
        ...(scalars.type === 'activeDirectory'
          ? { url: config.url as string, tlsMode: config.tlsMode as string }
          : {}),
        enforcementMode: scalars.enforcementMode ?? 'additive',
        autoConfirmRenames: scalars.autoConfirmRenames ?? false,
        deleteAfterDays: defaultDeleteAfterDays(scalars.type),
      },
    });

    return { id: target.id };
  });

  // Reconciled OUTSIDE the transaction. pg-boss writes to its own tables on
  // its own connection: a schedule write inside this transaction would neither
  // roll back with it nor be covered by it. Reconciled from the PARSED
  // scalars, which are exactly what the row above was written from, and never
  // from `input`.
  if (scheduler) {
    await applyTargetSchedule(scheduler, tenantId, {
      id: created.id,
      schedule: scalars.schedule ?? null,
      enabled: scalars.enabled ?? true,
    });
  }
  return created;
}

export interface UpdateTargetInput extends Partial<CreateTargetInput> {
  thresholds?: Partial<GuardThresholds>;
  ladder?: Partial<LadderSettings>;
  preHireDays?: number;
  maxAttempts?: number;
  concurrency?: number;
  maintenanceWindow?: { enabled: boolean; days: number[]; startMinute: number; durationMinutes: number };
  /**
   * Mirror the org-unit tree as OUs. Refused for a target that does not
   * place accounts in containers: there is nothing there for it to mirror
   * into, and a setting that silently does nothing is one somebody will
   * believe is working.
   */
  mirrorOrgUnits?: boolean;
  /**
   * Where the mirrored tree hangs; null (or blank) means the target's base
   * DN. Validated below that base by `validateContainerDn`.
   */
  orgUnitRootDn?: string | null;
  /**
   * Push a person's new Syntra password to their account here. Active
   * Directory and Entra ID only; refused for any other type.
   */
  syncPassword?: boolean;
}

const maintenanceWindowSchema = z.object({
  enabled: z.boolean(),
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7)
    .refine((days) => new Set(days).size === days.length, 'days must be unique'),
  startMinute: z.number().int().min(0).max(1439),
  durationMinutes: z.number().int().min(1).max(1440),
}).strict();

/** What a saved update leaves for `finishTargetUpdate` to do after the commit. */
export interface TargetUpdateResult {
  schedule: string | null;
  enabled: boolean;
  credentialReplaced: boolean;
}

/**
 * The whole of an update that belongs in a transaction: validation, the row,
 * the vault and the audit events. `updateTarget` runs it in its own
 * transaction; an approved change request runs it in the approver's.
 * `finishTargetUpdate` must follow the commit.
 */
export async function updateTargetInTransaction(
  tx: TenantClient,
  provider: MasterKeyProvider,
  actorUserId: string | null,
  targetId: string,
  input: UpdateTargetInput,
): Promise<TargetUpdateResult> {
  let config: Record<string, unknown> | undefined;
  if (input.config !== undefined) {
    // Only to learn which schema to parse `input.config` against.
    const existing = await tx.targetSystem.findUnique({ where: { id: targetId }, select: { type: true } });
    if (!existing) throw new TargetNotFoundError(targetId);
    const effectiveType = input.type ?? existing.type;
    config = targetConfigSchemaFor(effectiveType).parse(input.config) as Record<string, unknown>;
    assertEncryptedTransport(effectiveType, config);
    assertSavableTargetConfig(effectiveType, config);
  }
  // Every scalar is optional on an update, so the create schema is reused
  // partially rather than restated. `.partial()` keeps the same bounds.
  const scalars = createScalarsSchema.partial().strict().parse({
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.type === undefined ? {} : { type: input.type }),
    ...(input.bindPassword === undefined ? {} : { bindPassword: input.bindPassword }),
    ...(input.pairedDirectorySourceId === undefined
      ? {}
      : { pairedDirectorySourceId: input.pairedDirectorySourceId }),
    ...(input.schedule === undefined ? {} : { schedule: input.schedule }),
    ...(input.autoApply === undefined ? {} : { autoApply: input.autoApply }),
    ...(input.autoConfirmRenames === undefined
      ? {}
      : { autoConfirmRenames: input.autoConfirmRenames }),
    ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
    ...(input.enforcementMode === undefined
      ? {}
      : { enforcementMode: input.enforcementMode }),
  });
  const ladderInput = ladderInputSchema.parse(input.ladder ?? {});
  const runSettings = runSettingsSchema.parse({
    ...(input.preHireDays === undefined ? {} : { preHireDays: input.preHireDays }),
    ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
    ...(input.concurrency === undefined ? {} : { concurrency: input.concurrency }),
  });
  const thresholds = pickThresholds(input.thresholds);
  const maintenanceWindow = input.maintenanceWindow === undefined
    ? undefined
    : maintenanceWindowSchema.parse(input.maintenanceWindow);

  const after = await (async () => {
    const before = await tx.targetSystem.findUnique({ where: { id: targetId } });
    if (!before) throw new TargetNotFoundError(targetId);
    await assertPairedSourceExists(tx, scalars.pairedDirectorySourceId);
    // Only a config that CHANGES the address domain is refused here: a target
    // saved before domains were verified can still have its schedule edited,
    // and its runs say why they fail until the domain is verified.
    if (config !== undefined) {
      const type = scalars.type ?? before.type;
      const changed = type !== before.type || entraUpnDomain(config) !== entraUpnDomain(before.config);
      if (changed) assertTargetDomainsVerified(type, config, await verifiedEmailDomains(tx));
    }

    const ladder = {
      entitlementRevocationDelayDays:
        ladderInput.entitlementRevocationDelayDays ??
        before.entitlementRevocationDelayDays,
      disableGraceDays: ladderInput.disableGraceDays ?? before.disableGraceDays,
      archiveAfterDays:
        ladderInput.archiveAfterDays === undefined
          ? before.archiveAfterDays
          : ladderInput.archiveAfterDays,
      deleteAfterDays:
        ladderInput.deleteAfterDays === undefined
          ? before.deleteAfterDays
          : ladderInput.deleteAfterDays,
    };
    assertLadder({ ...ladder, type: scalars.type ?? before.type, config: config ?? before.config });
    assertCredentialShape(scalars.type ?? before.type, scalars.bindPassword);

    // Mirroring is judged against the configuration the target will HAVE, so
    // a save that changes the base DN and the root together is checked as one.
    const effectiveType = scalars.type ?? before.type;
    const effectiveConfig = config ?? before.config;
    const orgUnitRootDn =
      input.orgUnitRootDn === undefined
        ? undefined
        : input.orgUnitRootDn === null || input.orgUnitRootDn.trim() === ''
          ? null
          : input.orgUnitRootDn.trim();
    const mirrorOrgUnits = input.mirrorOrgUnits;
    if (mirrorOrgUnits !== undefined && typeof mirrorOrgUnits !== 'boolean') {
      throw new LadderConfigurationError('invalid-mirror-org-units', 'mirrorOrgUnits', 'mirrorOrgUnits must be true or false');
    }
    const mirroringAfter = mirrorOrgUnits ?? before.mirrorOrgUnits;
    if (mirrorOrgUnits === true && !targetPlacesAccountsInContainers(effectiveType, effectiveConfig)) {
      // `LadderConfigurationError` for its shape rather than its name: a code,
      // the field to highlight and a sentence, which the route already turns
      // into a 422 an editor can place beside the control.
      throw new LadderConfigurationError(
        'mirror-unsupported',
        'mirrorOrgUnits',
        'this target has no containers to mirror org units into',
      );
    }
    const syncPassword = input.syncPassword;
    if (syncPassword !== undefined && typeof syncPassword !== 'boolean') {
      throw new LadderConfigurationError('invalid-sync-password', 'syncPassword', 'syncPassword must be true or false');
    }
    if (
      syncPassword === true &&
      !(PASSWORD_SYNC_TARGET_TYPES as readonly string[]).includes(effectiveType)
    ) {
      throw new LadderConfigurationError(
        'sync-password-unsupported',
        'syncPassword',
        'Password sync is available for Active Directory and Entra ID targets only.',
      );
    }
    const rootToCheck = orgUnitRootDn === undefined ? before.orgUnitRootDn : orgUnitRootDn;
    if (
      rootToCheck !== null &&
      (orgUnitRootDn !== undefined || config !== undefined || (mirrorOrgUnits === true && mirroringAfter))
    ) {
      const validated = validateContainerDn(rootToCheck, baseDnOf(effectiveConfig));
      if (!validated.ok) {
        throw new LadderConfigurationError('invalid-org-unit-root', 'orgUnitRootDn', validated.message);
      }
    }

    await tx.targetSystem.update({
      where: { id: targetId },
      data: {
        ...(scalars.name === undefined ? {} : { name: scalars.name }),
        ...(scalars.type === undefined ? {} : { type: scalars.type }),
        // `as never`: same reason as `createTarget`'s cast above.
        ...(config === undefined ? {} : { config: config as never }),
        ...(scalars.schedule === undefined ? {} : { schedule: scalars.schedule }),
        ...(scalars.autoApply === undefined ? {} : { autoApply: scalars.autoApply }),
        ...(scalars.autoConfirmRenames === undefined
          ? {}
          : { autoConfirmRenames: scalars.autoConfirmRenames }),
        ...(scalars.enabled === undefined ? {} : { enabled: scalars.enabled }),
        ...(scalars.enforcementMode === undefined
          ? {}
          : { enforcementMode: scalars.enforcementMode }),
        ...(scalars.pairedDirectorySourceId === undefined
          ? {}
          : { pairedDirectorySourceId: scalars.pairedDirectorySourceId }),
        ...(runSettings.preHireDays === undefined
          ? {}
          : { preHireDays: runSettings.preHireDays }),
        ...(runSettings.maxAttempts === undefined
          ? {}
          : { maxAttempts: runSettings.maxAttempts }),
        ...(runSettings.concurrency === undefined
          ? {}
          : { concurrency: runSettings.concurrency }),
        ...(ladderInput.reenableWithoutConfirmationDays === undefined
          ? {}
          : {
              reenableWithoutConfirmationDays:
                ladderInput.reenableWithoutConfirmationDays,
            }),
        ...(ladderInput.renameEnabled === undefined
          ? {}
          : { renameEnabled: ladderInput.renameEnabled }),
        // Written to the row and nowhere else. Turning mirroring on writes
        // nothing to the directory: the next run derives the rows and
        // proposes the OUs, under the guard, where a person can read them.
        ...(mirrorOrgUnits === undefined ? {} : { mirrorOrgUnits }),
        ...(orgUnitRootDn === undefined ? {} : { orgUnitRootDn }),
        ...(syncPassword === undefined ? {} : { syncPassword }),
        entitlementRevocationDelayDays: ladder.entitlementRevocationDelayDays,
        disableGraceDays: ladder.disableGraceDays,
        archiveAfterDays: ladder.archiveAfterDays,
        deleteAfterDays: ladder.deleteAfterDays,
        // Eight named columns, never a spread of whatever arrived.
        ...thresholds,
        ...(maintenanceWindow === undefined ? {} : {
          maintenanceWindowEnabled: maintenanceWindow.enabled,
          maintenanceWindowDays: maintenanceWindow.days,
          maintenanceWindowStartMinute: maintenanceWindow.startMinute,
          maintenanceWindowDurationMinutes: maintenanceWindow.durationMinutes,
        }),
      },
    });

    if (scalars.bindPassword !== undefined) {
      // `before.secretName`, NOT `secretNameFor(targetId)`. The row names the
      // vault entry, `targetWithCredential` reads the entry the row names, and
      // a rotation that writes to a *derived* name would leave the row still
      // pointing at the old ciphertext: the write succeeds, the audit event
      // says `credentialReplaced: true`, and the target goes on binding with
      // the credential the administrator just retired. The two must be the
      // same string by construction rather than by both being computed the
      // same way.
      await putSecret(tx, provider, before.secretName, scalars.bindPassword);
    }

    await recordEvent(tx, {
      actorUserId,
      action: 'provision.target.update',
      targetType: 'TargetSystem',
      targetId,
      outcome: 'success',
      sourceIp: null,
      payload: {
        ...(scalars.enforcementMode === undefined
          ? {}
          : {
              enforcementMode: {
                from: before.enforcementMode,
                to: scalars.enforcementMode,
              },
            }),
        // A from/to pair whenever it was sent, changed or not, like the mode
        // above. It decides whether a sign-in name changes with nobody asked,
        // and "who turned that on, and when" must be answerable from the log
        // rather than inferred from the renames that followed.
        ...(scalars.autoConfirmRenames === undefined
          ? {}
          : {
              autoConfirmRenames: {
                from: before.autoConfirmRenames,
                to: scalars.autoConfirmRenames,
              },
            }),
        // From/to whenever sent, like `autoConfirmRenames`: whether the
        // directory's OU tree follows Syntra's, and from where, is a question
        // somebody asks after an OU appears or moves.
        ...(mirrorOrgUnits === undefined
          ? {}
          : { mirrorOrgUnits: { from: before.mirrorOrgUnits, to: mirrorOrgUnits } }),
        ...(syncPassword === undefined
          ? {}
          : { syncPassword: { from: before.syncPassword, to: syncPassword } }),
        ...(orgUnitRootDn === undefined
          ? {}
          : { orgUnitRootDn: { from: before.orgUnitRootDn, to: orgUnitRootDn } }),
        ...(input.thresholds === undefined ? {} : { thresholds }),
        ladder,
        credentialReplaced: scalars.bindPassword !== undefined,
        ...(maintenanceWindow === undefined ? {} : { maintenanceWindow }),
      },
    });
    if (scalars.bindPassword !== undefined) {
      // Its own security event as well as the flag above (backlog #52): the
      // update event is configuration and is not in any webhook group, so a
      // credential replaced in place was invisible to every subscriber.
      await recordConnectorCredentialChanged(tx, actorUserId, 'TargetSystem', targetId);
    }

    // Read AFTER the update, and from the row rather than from the request
    // body: an update that only sets `enabled: false` says nothing about the
    // cron expression, and one that only clears the cron expression says
    // nothing about `enabled`. Reconciling from the input alone leaves the old
    // schedule firing at a target the administrator just stopped.
    return tx.targetSystem.findUniqueOrThrow({
      where: { id: targetId },
      select: { schedule: true, enabled: true },
    });
  })();
  return { ...after, credentialReplaced: scalars.bindPassword !== undefined };
}

/** What follows the commit of `updateTargetInTransaction`. */
export async function finishTargetUpdate(
  tenantId: string,
  targetId: string,
  after: TargetUpdateResult,
  scheduler?: Scheduler,
): Promise<void> {
  if (after.credentialReplaced) {
    // A rotation invalidates every access token the old credential obtained.
    // The caches are process-wide and in memory, so a run already holding a
    // token minted by the retired secret would otherwise keep using it for
    // the rest of its hour -- and a rotation done BECAUSE the old secret was
    // compromised would not take effect until then. Cleared after the commit,
    // so a rolled-back write does not drop a cache that was still right.
    forgetAccessTokens();
    forgetEntraTokens();
  }

  // Outside the transaction, for the reason `createTarget` records.
  if (scheduler) {
    await applyTargetSchedule(scheduler, tenantId, {
      id: targetId,
      schedule: after.schedule,
      enabled: after.enabled,
    });
  }
}

export async function updateTarget(
  tenantId: string,
  provider: MasterKeyProvider,
  actorUserId: string | null,
  targetId: string,
  input: UpdateTargetInput,
  scheduler?: Scheduler,
): Promise<void> {
  const after = await withTenant(tenantId, (tx) =>
    updateTargetInTransaction(tx, provider, actorUserId, targetId, input),
  );
  await finishTargetUpdate(tenantId, targetId, after, scheduler);
}

export async function deleteTarget(
  tenantId: string,
  actorUserId: string | null,
  targetId: string,
  confirm: boolean,
  scheduler?: Scheduler,
): Promise<{ ok: boolean; counts?: Record<string, number> }> {
  const result = await withTenant(tenantId, async (tx) => {
    // Read before the counts, so a request naming a target that is not there
    // fails as "no such target" rather than reporting three convincing zeroes
    // and, on `confirm: true`, a Prisma P2025 from two statements further on.
    const target = await tx.targetSystem.findUnique({ where: { id: targetId } });
    if (!target) throw new TargetNotFoundError(targetId);

    const counts = {
      accounts: await tx.targetAccount.count({ where: { targetSystemId: targetId } }),
      rules: await tx.businessRule.count({ where: { targetSystemId: targetId } }),
      entitlements: await tx.entitlement.count({ where: { targetSystemId: targetId } }),
    };
    if (!confirm) return { ok: false, counts };

    // The bind credential goes with the target that used it, as
    // `deleteSource` does for a directory source. A vault entry nothing can
    // reach any more is a credential nobody is watching, and the name is
    // derived from an id that will never be issued again, so nothing will ever
    // overwrite it either.
    await deleteSecret(tx, target.secretName);
    await tx.targetSystem.delete({ where: { id: targetId } });
    await recordEvent(tx, {
      actorUserId,
      action: 'provision.target.delete',
      targetType: 'TargetSystem',
      targetId,
      outcome: 'success',
      sourceIp: null,
      payload: counts,
    });
    return { ok: true };
  });

  // Only when the delete actually happened: `confirm: false` reports the
  // counts and deletes nothing, and unscheduling there would stop a target
  // that still exists, from a request that was a question rather than an
  // instruction. A schedule left behind after a real delete fires for ever at
  // a target that is not there, and the handler's `findUnique` returns null
  // every time -- a job failing silently on a timer nobody remembers setting.
  if (result.ok && scheduler) {
    await removeTargetSchedule(scheduler, tenantId, targetId);
  }
  return result;
}

/**
 * The configuration plus the bind credential, for the run to use *outside* any
 * transaction. Returns plain data, deliberately not a `tx` handle: nothing
 * downstream may hold one open across a target read.
 *
 * The stored configuration is re-parsed rather than cast. A cast asserts that
 * a column written by some earlier version of this code still satisfies the
 * schema this one compiled against, and asserting it is not the same as it
 * being true — a config missing a key the schema has since added would reach
 * the connector as `undefined` and be discovered as a malformed LDAP request
 * against a live directory. Parsing also resolves the defaults, so callers see
 * the same values the connector will use.
 */
export async function targetWithCredential(
  tx: TenantClient,
  provider: MasterKeyProvider,
  targetId: string,
): Promise<(Record<string, unknown> & { bindPassword: string }) | null> {
  const target = await tx.targetSystem.findUnique({ where: { id: targetId } });
  if (!target) return null;
  const bindPassword = await getSecret(tx, provider, target.secretName);
  if (bindPassword === null) return null;
  return {
    ...(targetConfigSchemaFor(target.type).parse(target.config) as Record<string, unknown>),
    bindPassword,
  };
}

/**
 * Tests a configuration, optionally borrowing a saved target's credential.
 *
 * Borrowing requires the transport — URL, TLS mode and certificate setting —
 * to match the saved target, so a test cannot be pointed at an
 * attacker-controlled socket to harvest the credential. This is the rule
 * Directory Sync arrived at after a security review, adopted here at the
 * start rather than after.
 */
const testScalarsSchema = z.object({
  /**
   * `.min(1)`, and this is the one function in this file that puts a credential
   * on a socket.
   *
   * An empty string is not an absent value. `''` is not `undefined`, so it
   * skipped the borrow, the transport comparison and the vault read entirely,
   * and went to the directory as `client.bind(bindDn, '')` — a simple bind with
   * a name and a zero-length password, which RFC 4513 §5.1.2 calls an
   * *unauthenticated authentication mechanism* and which OpenLDAP and Samba
   * answer with `success` and an anonymous authorization. The connector's
   * roll-up returns `ok: true` whenever the bind succeeded, so the caller was
   * told "Connected; 4 of 4 write rights not confirmed" — which reads as a
   * reachable target with a permissions problem rather than as a credential
   * that never authenticated at all.
   *
   * Validated here rather than left to `testTargetRequestSchema`, for the
   * reason `createScalarsSchema` states two hundred lines up: the route is not
   * the only caller a service is entitled to expect, and this is the only
   * exported function in the file that was trusting one.
   */
  bindPassword: z.string().min(1).max(TARGET_CREDENTIAL_MAX).optional(),
  borrowFromTargetId: z.string().uuid().optional(),
});

/** Scheme, host and port equal. An unparseable URL is never the same origin. */
function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** A loop, not `/\/+$/`, which is quadratic on a long slash run (CodeQL js/polynomial-redos). */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--;
  return value.slice(0, end);
}

/**
 * Whether a REST target's test would send the saved credential to the same
 * place the saved document does: the same `baseUrl` origin and the same
 * authentication, including where an OAuth secret is posted. Paths and
 * mappings may differ; that is what a test of an edited document is for.
 */
export function sameHttpCredentialDestination(saved: unknown, requested: unknown): boolean {
  const documentOf = (config: unknown) =>
    (config as { document?: { baseUrl?: unknown; auth?: Record<string, unknown> } } | null)?.document;
  const a = documentOf(saved);
  const b = documentOf(requested);
  if (typeof a?.baseUrl !== 'string' || typeof b?.baseUrl !== 'string') return false;
  if (!sameOrigin(a.baseUrl, b.baseUrl)) return false;
  // `subject` and `scopes`: a borrowed Google service-account key must not be
  // used to act as a different admin, or with wider scopes, than it was saved for.
  const keys = ['type', 'tokenUrl', 'clientId', 'clientAuth', 'username', 'credentialAs', 'header', 'prefix', 'param', 'subject', 'scopes'];
  return keys.every((key) => JSON.stringify(a.auth?.[key] ?? null) === JSON.stringify(b.auth?.[key] ?? null));
}

export async function testTargetConfiguration(
  tenantId: string,
  provider: MasterKeyProvider,
  input: { type: string; config: unknown; bindPassword?: string; borrowFromTargetId?: string },
): Promise<ConnectionResult> {
  const type = z.enum(TARGET_TYPES).parse(input.type);
  const config = targetConfigSchemaFor(type).parse(input.config) as Record<string, unknown>;
  const scalars = testScalarsSchema.parse(input);

  let bindPassword = scalars.bindPassword;
  if (bindPassword === undefined) {
    if (scalars.borrowFromTargetId === undefined) {
      return { ok: false, message: 'no credential supplied and none to borrow' };
    }
    const borrowFromTargetId = scalars.borrowFromTargetId;
    const saved = await withTenant(tenantId, async (tx) => {
      const target = await tx.targetSystem.findUnique({
        where: { id: borrowFromTargetId },
      });
      if (!target) return null;
      if (type === 'entraId' && target.type === 'httpJson') {
        // The one cross-type borrow: the native Entra connector testing with
        // the secret a document-driven Entra target already holds. Allowed
        // only when the document's token endpoint and client id are exactly
        // the ones the native config would post the secret to, and the Graph
        // base is the document's own base -- the same rule as below, applied
        // across the two shapes an Entra target can take.
        const document = (target.config as { document?: { auth?: { type?: string; tokenUrl?: string; clientId?: string }; baseUrl?: string } }).document;
        const requested = config as { tenantId: string; clientId: string; graphBaseUrl: string; tokenUrl?: string };
        const derivedTokenUrl = requested.tokenUrl ?? `https://login.microsoftonline.com/${requested.tenantId}/oauth2/v2.0/token`;
        if (
          document?.auth?.type !== 'oauth2' ||
          document.auth.tokenUrl !== derivedTokenUrl ||
          document.auth.clientId !== requested.clientId ||
          (document.baseUrl ?? '').replace(/\/$/, '') !== requested.graphBaseUrl.replace(/\/$/, '')
        ) {
          return 'mismatch' as const;
        }
        return getSecret(tx, provider, target.secretName);
      }
      if (target.type !== type) return 'mismatch' as const;
      // The Active-Directory-specific transport comparison — url, tlsMode,
      // rejectUnauthorized — only makes sense for that connector's own config
      // shape; a type match is asserted above first, so this cast is sound.
      // Parsed, not cast, and for the reason this comparison exists: the
      // saved side must be resolved the same way the requested side is, or
      // `rejectUnauthorized` absent from an older row compares unequal to the
      // `true` the schema fills in, and every borrow is refused for a
      // difference that is not one.
      if (type === 'activeDirectory') {
        const savedConfig = targetConfigSchemaFor(target.type).parse(target.config) as {
          url: string;
          tlsMode: string;
          rejectUnauthorized: boolean;
        };
        const requested = config as { url: string; tlsMode: string; rejectUnauthorized: boolean };
        if (
          savedConfig.url.trim() !== requested.url.trim() ||
          savedConfig.tlsMode !== requested.tlsMode ||
          savedConfig.rejectUnauthorized !== requested.rejectUnauthorized
        ) {
          return 'mismatch' as const;
        }
      }
      if (type === 'httpJson') {
        // Parsed for the reason the Active Directory comparison below is: a
        // default the schema fills in (`clientAuth`) must not read as a
        // difference from a row saved before it existed.
        const savedConfig = targetConfigSchemaFor(target.type).safeParse(target.config);
        if (!savedConfig.success || !sameHttpCredentialDestination(savedConfig.data, config)) {
          return 'mismatch' as const;
        }
      }
      if (type === 'scim2') {
        // The bearer token is sent to `baseUrl` on every request, so a test
        // naming another origin would hand the saved token to whoever answers
        // there. Same origin rule as `sameHttpCredentialDestination`.
        const savedConfig = targetConfigSchemaFor(target.type).safeParse(target.config);
        if (!savedConfig.success || !sameOrigin((savedConfig.data as { baseUrl: string }).baseUrl, (config as { baseUrl: string }).baseUrl)) {
          return 'mismatch' as const;
        }
      }
      if (type === 'remote') {
        // The shared secret never leaves this process, but a request signed
        // with it is still a request somebody else could replay to the real
        // service inside its window. Signed only for the service it belongs to.
        const savedConfig = targetConfigSchemaFor(target.type).parse(target.config) as { baseUrl: string };
        const requested = config as { baseUrl: string };
        if (withoutTrailingSlashes(savedConfig.baseUrl) !== withoutTrailingSlashes(requested.baseUrl)) {
          return 'mismatch' as const;
        }
      }
      if (type === 'entraId') {
        // The same rule, for the same reason: the borrowed secret is POSTed
        // to `tokenUrl`, so a test that could name a different one would
        // hand the saved client secret to whoever answers there. The token
        // URL is derived from the tenant when absent, so the tenant is part
        // of the comparison too, and the Graph base URL is where the bearer
        // token then goes.
        const savedConfig = targetConfigSchemaFor(target.type).parse(target.config) as {
          tenantId: string;
          clientId: string;
          graphBaseUrl: string;
          tokenUrl?: string;
        };
        const requested = config as typeof savedConfig;
        if (
          savedConfig.tenantId !== requested.tenantId ||
          savedConfig.clientId !== requested.clientId ||
          savedConfig.graphBaseUrl !== requested.graphBaseUrl ||
          (savedConfig.tokenUrl ?? '') !== (requested.tokenUrl ?? '')
        ) {
          return 'mismatch' as const;
        }
      }
      return getSecret(tx, provider, target.secretName);
    });
    if (saved === 'mismatch') {
      return {
        ok: false,
        message:
          'a saved credential can only be reused by a target of the same type and transport',
      };
    }
    if (saved === null) return { ok: false, message: 'no saved credential' };
    bindPassword = saved;
  }

  // Outside any transaction: this is a network call.
  return targetConnectorFor(type).test({ ...config, bindPassword } as never);
}

/**
 * Attributes an account profile may never write, matched case-insensitively.
 *
 * `setMappings` in `sync/source-service.ts` refuses the same class of thing
 * for the same reason, and the reason is worth restating: `update_account`
 * carries the complete managed attribute set and the connector writes every
 * entry of it as a `replace`, and `update_account` is deliberately **absent**
 * from `GUARDED_ACTION_TYPES`. So an attribute template naming one of these
 * turns a profile edit into a capability the guard does not count, the ladder
 * does not sequence and the review screen does not describe.
 *
 * - `userAccountControl` — the disable bit. A profile could disable or enable
 *   every account it manages, bypassing the grace ladder entirely.
 * - `unicodePwd`, `userPassword`, `pwdLastSet` — the credential, outside the
 *   vault, the initial-password policy and the delivery choice.
 * - `member`, `memberOf`, `primaryGroupID` — group membership, outside the
 *   entitlement catalog, outside the remit and outside the per-entitlement
 *   revocation axis.
 * - `distinguishedName` — the connector reads this one as a **move**
 *   (`modifyDN`), so a template setting it relocates every managed account
 *   without a `rename_account` action and without its confirmation.
 * - `objectClass`, `objectCategory` — what the object is.
 * - `objectGUID`, `objectSid` — the anchor Provision correlates on.
 * - `sAMAccountName` — the correlation key, owned by
 *   `correlationKeyTemplate` and the rename ladder.
 * - `ntSecurityDescriptor` — the object's ACL.
 */
export const UNWRITABLE_ACCOUNT_ATTRIBUTES = [
  'userAccountControl',
  'unicodePwd',
  'userPassword',
  'pwdLastSet',
  'member',
  'memberOf',
  'primaryGroupID',
  'distinguishedName',
  'objectClass',
  'objectCategory',
  'objectGUID',
  'objectSid',
  'sAMAccountName',
  'ntSecurityDescriptor',
] as const;

const unwritableAttributes = new Set<string>(
  UNWRITABLE_ACCOUNT_ATTRIBUTES.map((a) => a.toLowerCase()),
);

/**
 * The initial password policy, as a shape rather than a bag.
 *
 * `z.record(z.unknown())` stores whatever arrives, and Task 14 reads the
 * column back with a cast — so `{ length: 2 }` and `{ lenght: 24 }` are both
 * saved without complaint and both produce a password nobody intended. The
 * five keys are the ones `generateInitialPassword` reads; `.strict()` is what
 * turns the misspelling into a message instead of a silent default.
 */
export const initialPasswordPolicySchema = z
  .object({
    length: z.number().int().min(12).max(256).optional(),
    requireUpper: z.boolean().optional(),
    requireLower: z.boolean().optional(),
    requireDigit: z.boolean().optional(),
    requireSymbol: z.boolean().optional(),
  })
  .strict();

/**
 * RFC 4512 `descr` (a letter, then letters, digits and hyphens) — Active
 * Directory's attribute names — OR a dotted path of the same shape (SCIM's
 * `name.givenName`, `name.familyName`). Active Directory never produces a
 * dotted name; dots support SCIM sub-attributes and underscores support
 * provider attributes such as FMX's `oidc_subject`.
 */
const LDAP_ATTRIBUTE_NAME = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z][A-Za-z0-9_-]*)*$/;

const attributeTemplatesSchema = z
  .record(
    z.string().max(64).regex(LDAP_ATTRIBUTE_NAME, {
      message: 'not a supported attribute name',
    }),
    /**
     * Non-blank, which every other template field on this schema already is.
     *
     * A blank template renders `{ ok: true, value: '' }` — no reference is
     * missing, because there is no reference — and `desiredState` writes `['']`
     * into the desired attributes. Active Directory refuses a zero-length
     * value, so the `update_account` fails; a failed action does not update
     * `lastAppliedAttributes`, so the next run computes the same difference and
     * proposes the same failing write, for that person and every other person
     * the profile applies to, on every run, for ever. An attribute a profile
     * does not want written is one the profile does not name.
     */
    z
      .string()
      .max(1024)
      .refine((template) => template.trim() !== '', {
        message:
          'an attribute template may not be blank',
      }),
  )
  .superRefine((templates, ctx) => {
    if (Object.keys(templates).length > 64) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'an account profile may set at most 64 attributes',
      });
    }
    for (const name of Object.keys(templates)) {
      if (unwritableAttributes.has(name.toLowerCase())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message:
            `an account profile may not write ${name}; provisioning actions set it`,
        });
      }
    }
  });

export const accountProfileSchema = z.object({
  // Bounded, per the carry-forward from Task 6: this is the profile write
  // boundary, and `correlationKeyTemplate` and `containerTemplate` are
  // rendered on every person in the tenant on every run.
  correlationKeyTemplate: z.string().min(1).max(1024),
  uniquenessStrategy: z.literal('numericSuffix').default('numericSuffix'),
  maxUniquenessAttempts: z.number().int().positive().max(200),
  containerTemplate: z.string().min(1).max(1024),
  // Required: a template that resolves to nothing must land somewhere known,
  // and Provision does not create organizational units in somebody else's
  // domain.
  fallbackContainer: z.string().min(1).max(1024),
  attributeTemplates: z.record(z.string(), z.string()).pipe(attributeTemplatesSchema),
  // `z.record(z.unknown())` on the way in so a caller holding an open bag —
  // a route body, a JSON column — still typechecks; the strict shape on the
  // way out is what actually decides.
  initialPasswordPolicy: z.record(z.string(), z.unknown()).pipe(initialPasswordPolicySchema),
  initialPasswordDelivery: z.enum(['manager', 'personalEmail', 'vaultOnly']),
  // Honoured where the target can express it (`firstSignInPasswordChange` in
  // @syntra/connectors). Default ON: an initial password somebody else was
  // sent -- a manager, a personal inbox -- is one that should not outlive the
  // first sign-in.
  requirePasswordChangeAtFirstSignIn: z.boolean().default(true),
  sensitiveApprovalReason: z.string().trim().min(20).max(1000).optional(),
}).superRefine((profile, ctx) => {
  if (
    sensitiveProfileMappings(profile.attributeTemplates).length > 0 &&
    profile.sensitiveApprovalReason === undefined
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sensitiveApprovalReason'],
      message: 'give a reason of at least 20 characters to send personal email to this target',
    });
  }
});
export type AccountProfileInput = z.input<typeof accountProfileSchema>;

export function sensitiveProfileMappings(attributeTemplates: Record<string, string>) {
  return Object.entries(attributeTemplates)
    .filter(([, template]) => /%person\.personalEmail(?:\.[^%]+)?%/i.test(template))
    .map(([targetAttribute]) => ({
      targetAttribute,
      sourceField: 'person.personalEmail' as const,
      classification: 'sensitive' as const,
    }));
}

/**
 * Refuses a profile that writes a literal domain nobody verified: the
 * `contoso.com` of `%person.givenName%@contoso.com` in an address attribute,
 * or in the account name of a target whose names are addresses. A domain that
 * comes from a placeholder is checked when it renders, per person.
 */
async function assertProfileDomainsVerified(
  tx: TenantClient,
  target: { type: string; config: unknown },
  profile: { correlationKeyTemplate: string; attributeTemplates: Record<string, string> },
): Promise<void> {
  const verified = await verifiedEmailDomains(tx);
  const templates: Array<[string, string]> = Object.entries(profile.attributeTemplates)
    .filter(([name]) => isAddressAttribute(name))
    .map(([name, template]) => [`attributeTemplates.${name}`, template]);
  if (correlationKeyPolicyFor(target.type, target.config).charset === 'email') {
    templates.unshift(['correlationKeyTemplate', profile.correlationKeyTemplate]);
  }
  for (const [field, template] of templates) {
    const [domain] = unverifiedTemplateDomains(template, verified);
    if (domain !== undefined) throw new EmailDomainNotVerifiedError(field, domain);
  }
}

export async function upsertAccountProfile(
  tenantId: string,
  actorUserId: string | null,
  targetId: string,
  input: AccountProfileInput,
): Promise<void> {
  const parsed = accountProfileSchema.parse(input);
  const { sensitiveApprovalReason, ...profile } = parsed;
  const sensitiveMappings = sensitiveProfileMappings(profile.attributeTemplates);
  await withTenant(tenantId, async (tx) => {
    const bound = await currentTenant(tx);
    // Named, so a profile for a target that is not there is a message rather
    // than a foreign-key violation two statements later.
    const target = await tx.targetSystem.findUnique({ where: { id: targetId } });
    if (!target) throw new TargetNotFoundError(targetId);
    await assertProfileDomainsVerified(tx, target, profile);

    // One statement rather than find-then-branch. `targetSystemId` is
    // `@unique` — the Task 1 deviation — so it is a valid unique selector, and
    // two concurrent saves of the same profile resolve in the database instead
    // of racing between the read and the write.
    await tx.accountProfile.upsert({
      where: { targetSystemId: targetId },
      create: {
        tenantId: bound,
        targetSystemId: targetId,
        ...profile,
        sensitiveApprovalReason: sensitiveMappings.length > 0 ? sensitiveApprovalReason! : null,
        sensitiveApprovedByUserId: sensitiveMappings.length > 0 ? actorUserId : null,
        sensitiveApprovedAt: sensitiveMappings.length > 0 ? new Date() : null,
      },
      update: {
        ...profile,
        sensitiveApprovalReason: sensitiveMappings.length > 0 ? sensitiveApprovalReason! : null,
        sensitiveApprovedByUserId: sensitiveMappings.length > 0 ? actorUserId : null,
        sensitiveApprovedAt: sensitiveMappings.length > 0 ? new Date() : null,
      },
    });

    await recordEvent(tx, {
      actorUserId,
      action: 'provision.profile.upsert',
      // The TargetSystem, not the AccountProfile: `targetId` below is the
      // target's id, and a `targetType` naming a different table than the id
      // belongs to is an audit row nothing can join. The profile is one per
      // target, so the target identifies it.
      targetType: 'TargetSystem',
      targetId,
      outcome: 'success',
      sourceIp: null,
      payload: {
        profile: 'AccountProfile',
        correlationKeyTemplate: profile.correlationKeyTemplate,
        containerTemplate: profile.containerTemplate,
        initialPasswordDelivery: profile.initialPasswordDelivery,
        requirePasswordChangeAtFirstSignIn: profile.requirePasswordChangeAtFirstSignIn,
        sensitiveMappings,
        sensitiveApprovalReason: sensitiveMappings.length > 0 ? sensitiveApprovalReason : null,
      },
    });
  });
}

/**
 * How deeply a stored condition may nest, and how many nodes it may hold.
 *
 * `conditionSchema` is `z.lazy` and recurses once per level with no cap of its
 * own — Task 5 flagged that and both Tasks 6 and 7 correctly refused it as out
 * of scope, being pure modules with no write boundary. This is the write
 * boundary, so it is enforced here.
 *
 * The numbers and the walk itself now live in `@syntra/contracts`, and are
 * re-exported rather than restated. `conditionRequestSchema` at the HTTP edge
 * is a second `z.lazy` that is parsed BEFORE anything in this package runs, so
 * the cap has to exist there too — and two copies of a cap that must agree is
 * a cap that eventually does not, silently and in the dangerous direction.
 * `@syntra/core` already depends on `@syntra/contracts`, so there is exactly
 * one definition and both boundaries share it.
 *
 * It fails closed either way: a 20,000-deep condition throws a `RangeError`
 * rather than parsing into something dangerous. What it costs is a stack
 * unwind per request, on a body a client chooses the size of, which is a cheap
 * denial of service against the one endpoint an administrator uses to fix
 * rules.
 */
export { MAX_CONDITION_DEPTH, MAX_CONDITION_NODES };

/**
 * The bounded condition schema.
 *
 * `z.preprocess` runs **before** the wrapped schema, and `fatal: true` stops
 * the pipeline there, so an over-deep condition is refused without
 * `conditionSchema` ever being entered — verified, not assumed: the `z.lazy`
 * callback is not invoked at all on a rejected input.
 *
 * Wired into the schema rather than offered as a helper next to it. Ruling P22
 * is about exactly this: a check that is safe only when somebody remembers to
 * call it will eventually not be called, and `businessRuleSchema` is what the
 * route layer will reach for.
 *
 * The cast restores the declared input type. `z.preprocess` types its input as
 * `unknown`, which would make `BusinessRuleInput['condition']` accept anything
 * and quietly delete the compile-time checking Task 5 built for callers
 * constructing a `Condition` in TypeScript. It is a cast over the *declared
 * shape* only — the validation underneath is `conditionSchema` itself, doing
 * all of the work it always did.
 */
export const boundedConditionSchema = z.preprocess((raw, ctx) => {
  const problem = conditionBoundsProblem(raw);
  if (problem !== null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem, fatal: true });
    return z.NEVER;
  }
  return raw;
}, conditionSchema) as unknown as z.ZodType<Condition>;

export const businessRuleSchema = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  condition: boundedConditionSchema,
  grantsAccount: z.boolean(),
  enabled: z.boolean(),
  entitlementIds: z.array(z.string().uuid()).max(512),
});
export type BusinessRuleInput = z.input<typeof businessRuleSchema>;

export async function upsertBusinessRule(
  tenantId: string,
  actorUserId: string | null,
  targetId: string,
  input: BusinessRuleInput,
): Promise<{ id: string }> {
  const rule = businessRuleSchema.parse(input);
  // Deduplicated before it is counted or written. `[e, e]` would otherwise
  // fail the ownership count below with a message about a foreign target —
  // the wrong reason, for a request that names nothing wrong — and, past it,
  // violate `@@unique([ruleId, entitlementId])` on the second insert.
  const entitlementIds = [...new Set(rule.entitlementIds)];

  return withTenant(tenantId, async (tx) => {
    const bound = await currentTenant(tx);

    // The rule being edited must belong to the target it is being edited
    // through. Without this, a caller naming a rule on target A through
    // target B's endpoint passes the ownership check below — which asks about
    // B's entitlements — and then attaches B's entitlements to A's rule.
    // That is precisely the cross-target grant the check exists to refuse,
    // reached by the one route the check does not look at.
    if (rule.id !== undefined) {
      const existing = await tx.businessRule.findUnique({ where: { id: rule.id } });
      if (!existing || existing.targetSystemId !== targetId) {
        throw new ProvisionOwnershipError('this rule does not belong to this target');
      }
    }

    // An entitlement from another target would grant access somewhere this
    // rule does not describe.
    if (entitlementIds.length > 0) {
      const owned = await tx.entitlement.count({
        where: { id: { in: entitlementIds }, targetSystemId: targetId },
      });
      if (owned !== entitlementIds.length) {
        throw new ProvisionOwnershipError(
          'an entitlement named by this rule does not belong to this target',
        );
      }
    }

    const row = rule.id
      ? await tx.businessRule.update({
          where: { id: rule.id },
          data: {
            name: rule.name,
            description: rule.description ?? null,
            condition: rule.condition,
            grantsAccount: rule.grantsAccount,
            enabled: rule.enabled,
          },
        })
      : await tx.businessRule.create({
          data: {
            tenantId: bound,
            targetSystemId: targetId,
            name: rule.name,
            description: rule.description ?? null,
            condition: rule.condition,
            grantsAccount: rule.grantsAccount,
            enabled: rule.enabled,
          },
        });

    await tx.ruleEntitlement.deleteMany({ where: { ruleId: row.id } });
    for (const entitlementId of entitlementIds) {
      await tx.ruleEntitlement.create({
        data: { tenantId: bound, ruleId: row.id, entitlementId },
      });
    }

    await recordEvent(tx, {
      actorUserId,
      action: rule.id ? 'provision.rule.update' : 'provision.rule.create',
      targetType: 'BusinessRule',
      targetId: row.id,
      outcome: 'success',
      sourceIp: null,
      payload: {
        name: rule.name,
        enabled: rule.enabled,
        grantsAccount: rule.grantsAccount,
        entitlementCount: entitlementIds.length,
        condition: rule.condition,
      },
    });

    return { id: row.id };
  });
}

export async function deleteBusinessRule(
  tenantId: string,
  actorUserId: string | null,
  ruleId: string,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const rule = await tx.businessRule.findUnique({ where: { id: ruleId } });
    if (!rule) throw new BusinessRuleNotFoundError(ruleId);
    await tx.businessRule.delete({ where: { id: ruleId } });
    await recordEvent(tx, {
      actorUserId,
      action: 'provision.rule.delete',
      targetType: 'BusinessRule',
      targetId: ruleId,
      outcome: 'success',
      sourceIp: null,
      payload: { name: rule.name, targetSystemId: rule.targetSystemId },
    });
  });
}

/**
 * Acknowledges or resolves one drift finding, and records who did it.
 *
 * **Audited, which is the whole reason this is a service and not four lines in
 * a route.** Acknowledging a finding is a person saying "this account holds
 * access Syntra never granted, and that is fine" — precisely the decision an
 * auditor needs a name against, and the only write in this package that used
 * to happen with no audit entry at all. Every other write here delegates to an
 * audited service, and the route now does too.
 *
 * The payload names the field that changed and the transition, and carries
 * neither `detail` nor `subjectAnchor`: the finding's own row holds those, and
 * the audit log is not the second place a target's object names should live.
 *
 * `findUnique` and a typed error rather than `updateMany` and a count. Row
 * Level Security makes another tenant's finding invisible, so a null here is
 * "not there" in both senses, and the route turns it into a 404 — which is
 * what the route's `updateMany` was reaching for. `update` after the read is
 * safe for the same reason the read was: both are inside one transaction.
 */
export async function acknowledgeDriftFinding(
  tenantId: string,
  actorUserId: string | null,
  findingId: string,
  status: 'acknowledged' | 'resolved',
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const finding = await tx.driftFinding.findUnique({ where: { id: findingId } });
    if (!finding) throw new DriftFindingNotFoundError(findingId);

    // Nothing changed, so nothing is recorded: an audit trail whose rows
    // include re-acknowledgements of what was already acknowledged is one
    // nobody can read the decisions out of.
    if (finding.status === status) return;

    await tx.driftFinding.update({
      where: { id: findingId },
      data: { status },
    });
    await recordEvent(tx, {
      actorUserId,
      action: 'provision.drift.acknowledge',
      targetType: 'DriftFinding',
      targetId: findingId,
      outcome: 'success',
      sourceIp: null,
      payload: {
        targetSystemId: finding.targetSystemId,
        kind: finding.kind,
        changed: ['status'],
        status: { from: finding.status, to: status },
      },
    });
  });
}
