import type { FastifyRequest } from 'fastify';
import type { TenantClient } from '@syntra/db';
import {
  LadderConfigurationError,
  PairedDirectorySourceNotFoundError,
  RotationRefusedError,
  TargetNotFoundError,
  cutOverRotationInTransaction,
  finishRotationCutOver,
  finishTargetUpdate,
  getSecret,
  heldSecretName,
  recordReadinessCheck,
  revisionOf,
  testTargetConfiguration,
  updateTargetInTransaction,
  type MasterKeyProvider,
  type PrivilegedChangeHandler,
  type PrivilegedChangeClass,
  type PrivilegedChangeHandlers,
  type RotationRefusal,
  type RotationView,
  type Scheduler,
  type UpdateTargetInput,
} from '@syntra/core';
import { ProblemError } from './plugins/problem-json.js';

/**
 * The `target_credentials` change class: the credential Syntra signs in to a
 * target system with, and where that credential is sent.
 *
 * Two writes are held. An update of a target that carries a new credential,
 * a new `config` or a new `type` (the credential goes wherever `config`
 * points); and the cut-over of a staged rotation for a target. The secret of
 * a held update is sealed in the vault under the request's own name
 * (`heldSecretName`) and is never stored on the request.
 */
export const TARGET_CONNECTION_OPERATION = 'provision.target_connection_update';
export const ROTATION_CUTOVER_OPERATION = 'credentials.rotation_cutover';

export interface TargetConnectionProposal {
  id: string;
  /** Every field of the update but the credential. */
  patch: Omit<UpdateTargetInput, 'bindPassword'>;
  /** A credential came with the change and is sealed under `heldSecretName`. */
  secretHeld: boolean;
}

export interface RotationCutoverProposal {
  rotationId: string;
}

/** Whether an update changes the credential or where it is sent. */
export function touchesTargetConnection(body: { bindPassword?: unknown; config?: unknown; type?: unknown }): boolean {
  return body.bindPassword !== undefined || body.config !== undefined || body.type !== undefined;
}

export async function targetConnectionRevision(tx: TenantClient, proposed: TargetConnectionProposal): Promise<string> {
  const row = await tx.targetSystem.findUnique({
    where: { id: proposed.id },
    select: { id: true, name: true, type: true, config: true, enabled: true, secretName: true },
  });
  return revisionOf(row);
}

/** Stable from staging until the rotation is cut over or closed. A new test does not change it. */
export async function rotationCutoverRevision(tx: TenantClient, proposed: RotationCutoverProposal): Promise<string> {
  const row = await tx.credentialRotation.findUnique({
    where: { id: proposed.rotationId },
    select: { id: true, systemKind: true, systemId: true, status: true },
  });
  return revisionOf(
    row
      ? { id: row.id, systemKind: row.systemKind, systemId: row.systemId, open: ['staged', 'verified', 'verification_failed'].includes(row.status) }
      : null,
  );
}

export function targetUpdateProblem(cause: unknown): never {
  if (cause instanceof TargetNotFoundError) {
    throw new ProblemError(404, 'not-found', 'Target not found');
  }
  if (cause instanceof LadderConfigurationError) {
    // 422, matching how core's other configuration refusals surface: the
    // body parsed and the values are individually in range -- what fails
    // is the order they put the rungs in.
    throw new ProblemError(422, cause.code, 'Cannot be saved', cause.message, {
      errors: [{ path: cause.field, message: cause.message }],
    });
  }
  if (cause instanceof PairedDirectorySourceNotFoundError) {
    // The target exists; the source it was asked to pair with does not.
    // A 404 here would read as "no such target" and send an
    // administrator looking in the wrong place.
    throw new ProblemError(400, 'invalid-paired-source', 'No such directory source', cause.message, {
      errors: [{ path: 'pairedDirectorySourceId', message: cause.message }],
    });
  }
  throw cause;
}

const ROTATION_STATUS: Record<RotationRefusal, number> = {
  not_found: 404,
  system_not_found: 404,
  no_credential: 409,
  already_open: 409,
  state: 409,
  not_verified: 409,
  verification_stale: 409,
  configuration_changed: 409,
  check_failed: 422,
};

export function rotationProblem(cause: unknown): never {
  if (cause instanceof RotationRefusedError) {
    throw new ProblemError(
      ROTATION_STATUS[cause.code],
      `rotation-${cause.code.replace(/_/g, '-')}`,
      'Rotation refused',
      cause.message,
    );
  }
  throw cause;
}

class DryRunRollback extends Error {}

/**
 * Runs a write and rolls it back, to learn whether it would be refused.
 * A held change is validated this way before it is stored, so the requester
 * gets the refusal the direct route would give and nothing is written.
 */
export async function dryRun(request: FastifyRequest, work: (tx: TenantClient) => Promise<unknown>): Promise<void> {
  try {
    await request.db(async (tx) => {
      await work(tx);
      throw new DryRunRollback();
    });
  } catch (cause) {
    if (!(cause instanceof DryRunRollback)) throw cause;
  }
}

/**
 * Tries a replaced credential against the saved configuration and records
 * the outcome as a readiness check. Outside any transaction: it opens a
 * socket to a third party.
 */
export async function recordCredentialReadiness(
  request: FastifyRequest,
  provider: MasterKeyProvider,
  targetId: string,
  startedAt: number,
): Promise<void> {
  const saved = await request.db((tx) =>
    tx.targetSystem.findUnique({ where: { id: targetId }, select: { type: true, config: true } }),
  );
  if (!saved) return;
  const result = await testTargetConfiguration(request.tenantId, provider, {
    type: saved.type,
    config: saved.config,
    borrowFromTargetId: targetId,
  }).catch((cause: unknown) => ({
    ok: false,
    message: cause instanceof Error ? cause.message : String(cause),
  }));
  await recordReadinessCheck(request.tenantId, {
    systemKind: 'target',
    systemId: targetId,
    configuration: saved.config,
    capabilities:
      'rights' in result ? (result.rights?.map((right) => `${right.right}:${right.status}`) ?? []) : [],
    status: result.ok ? 'passed' : 'failed',
    latencyMs: Date.now() - startedAt,
    message: `credential rotated: ${result.message}`,
    actorUserId: request.session.userId,
  });
}

/**
 * What follows the commit of an approved change in this class: token caches,
 * the target's schedule, and the readiness check of a replaced credential.
 */
export async function afterTargetCredentialChange(
  request: FastifyRequest,
  provider: MasterKeyProvider,
  operation: string,
  result: unknown,
  scheduler: Scheduler | undefined,
): Promise<void> {
  if (operation === ROTATION_CUTOVER_OPERATION) {
    finishRotationCutOver();
    return;
  }
  if (operation !== TARGET_CONNECTION_OPERATION) return;
  const startedAt = Date.now();
  const { targetId, credentialReplaced } = result as { targetId: string; credentialReplaced: boolean };
  const row = await request.db((tx) =>
    tx.targetSystem.findUnique({ where: { id: targetId }, select: { schedule: true, enabled: true } }),
  );
  if (!row) return;
  await finishTargetUpdate(request.tenantId, targetId, { ...row, credentialReplaced }, scheduler);
  if (credentialReplaced) await recordCredentialReadiness(request, provider, targetId, startedAt);
}

/** The cut-over of a staged rotation, as a held change of the given class. */
export function rotationCutoverHandler(
  keyProvider: MasterKeyProvider,
  operation: string,
  changeClass: PrivilegedChangeClass,
  present: (view: RotationView) => Record<string, unknown>,
): PrivilegedChangeHandler {
  return {
    operation,
    changeClass,
    revision: (tx, proposed) => rotationCutoverRevision(tx, proposed as RotationCutoverProposal),
    async apply(tx, raw, context) {
      const proposed = raw as RotationCutoverProposal;
      const view = await cutOverRotationInTransaction(tx, keyProvider, context.actorUserId, proposed.rotationId).catch(
        rotationProblem,
      );
      return present(view);
    },
    record: (result) => result as Record<string, unknown>,
  };
}

export function buildTargetChangeHandlers(options: { keyProvider: MasterKeyProvider }): PrivilegedChangeHandlers {
  const targetConnection: PrivilegedChangeHandler = {
    operation: TARGET_CONNECTION_OPERATION,
    changeClass: 'target_credentials',
    revision: (tx, proposed) => targetConnectionRevision(tx, proposed as TargetConnectionProposal),
    async apply(tx, raw, context) {
      const proposed = raw as TargetConnectionProposal;
      let bindPassword: string | undefined;
      if (proposed.secretHeld) {
        const held = await getSecret(tx, options.keyProvider, heldSecretName(context.requestId));
        if (held === null) {
          throw new ProblemError(
            409,
            'held-secret-missing',
            'Credential not found',
            'The credential sent with this request is gone. Reject it and ask for the change again.',
          );
        }
        bindPassword = held;
      }
      const after = await updateTargetInTransaction(tx, options.keyProvider, context.actorUserId, proposed.id, {
        ...proposed.patch,
        ...(bindPassword === undefined ? {} : { bindPassword }),
      }).catch(targetUpdateProblem);
      return { targetId: proposed.id, credentialReplaced: after.credentialReplaced };
    },
    record: (result) => result as Record<string, unknown>,
  };

  const rotationCutover = rotationCutoverHandler(options.keyProvider, ROTATION_CUTOVER_OPERATION, 'target_credentials', (view) => ({
    rotationId: view.id,
    targetId: view.systemId,
    status: view.status,
  }));

  return {
    [TARGET_CONNECTION_OPERATION]: targetConnection,
    [ROTATION_CUTOVER_OPERATION]: rotationCutover,
  };
}
