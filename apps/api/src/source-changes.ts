import type { FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import type { TenantClient } from '@syntra/db';
import {
  PersonSourceCredentialRequiredError,
  applyPersonSourceSchedule,
  applySourceSchedule,
  finishRotationCutOver,
  getSecret,
  heldSecretName,
  recordConnectorCredentialChanged,
  recordEvent,
  revisionOf,
  updatePersonSource,
  updateSource,
  type MasterKeyProvider,
  type PrivilegedChangeHandler,
  type PrivilegedChangeHandlers,
  type Scheduler,
  type UpdatePersonSourceInput,
  type UpdateSourceInput,
} from '@syntra/core';
import { ProblemError } from './plugins/problem-json.js';
import { rotationCutoverHandler } from './target-changes.js';

/**
 * The `source_credentials` change class: the credential Syntra reads a
 * directory source or an HR source with, and where that credential is sent.
 *
 * Held: an update of either kind of source that carries a new credential or
 * a new `config`, and the cut-over of a staged rotation for one. The secret
 * of a held update is sealed in the vault under the request's own name
 * (`heldSecretName`) and is never stored on the request.
 */
export const SOURCE_CONNECTION_OPERATION = 'sync.source_connection_update';
export const PERSON_SOURCE_CONNECTION_OPERATION = 'sync.person_source_connection_update';
export const SOURCE_ROTATION_CUTOVER_OPERATION = 'credentials.source_rotation_cutover';

export interface SourceChangeActor {
  userId: string;
  sourceIp: string | null;
}

export interface SourceConnectionProposal {
  id: string;
  /** Every field of the update but the bind password. */
  patch: Omit<UpdateSourceInput, 'bindPassword'>;
  secretHeld: boolean;
}

export interface PersonSourceConnectionProposal {
  id: string;
  /** Every field of the update but the credential. */
  patch: Omit<UpdatePersonSourceInput, 'credential'>;
  secretHeld: boolean;
}

export async function sourceConnectionRevision(tx: TenantClient, proposed: { id: string }): Promise<string> {
  const row = await tx.directorySource.findUnique({
    where: { id: proposed.id },
    select: { id: true, name: true, type: true, config: true, enabled: true, secretName: true },
  });
  return revisionOf(row);
}

export async function personSourceConnectionRevision(tx: TenantClient, proposed: { id: string }): Promise<string> {
  const row = await tx.personSource.findUnique({
    where: { id: proposed.id },
    select: { id: true, name: true, type: true, config: true, enabled: true, secretName: true },
  });
  return revisionOf(row);
}

/**
 * The whole of a directory source update: the name check, the row, the vault
 * and the audit events. The direct route and an approved change request both
 * run it.
 */
export async function applySourceUpdate(
  tx: TenantClient,
  provider: MasterKeyProvider,
  actor: SourceChangeActor,
  id: string,
  body: UpdateSourceInput,
) {
  if (body.name !== undefined) {
    const clash = await tx.directorySource.findFirst({ where: { name: body.name, id: { not: id } } });
    if (clash) {
      throw new ProblemError(409, 'conflict', 'Conflict', `a source is already named ${body.name}`);
    }
  }

  let updated;
  try {
    updated = await updateSource(tx, provider, id, body);
  } catch (cause) {
    // `ZodError` only, and deliberately narrow. The one failure in here
    // that is the caller's mistake is a rejected connection
    // configuration — a TLS mode contradicting the URL scheme, a missing
    // search base — and that is the only thing `ldapConfigSchema.parse`
    // throws. Everything else this can raise is ours: a vault failure, a
    // P2002 from the name-clash race the pre-check above cannot close
    // under READ COMMITTED, a dropped connection. Repeating any of those
    // back as a 400 with `cause.message` as the RFC 9457 `detail` both
    // misstates whose fault it is and leaks whatever the message
    // happened to carry, against this API's own stated policy (see
    // plugins/problem-json.ts). Rethrown, they reach the error handler,
    // which logs them and tells the client nothing but 500.
    if (cause instanceof ZodError) {
      throw new ProblemError(
        400,
        'invalid-config',
        'Invalid source configuration',
        cause.issues.map((i) => i.message).join('; '),
        // The same `errors[]` shape the validation handler produces for
        // a body rejected at the contract boundary, so an editor marks
        // the offending field the same way whichever check caught it.
        { errors: cause.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) },
      );
    }
    throw cause;
  }
  if (!updated) throw new ProblemError(404, 'not-found', 'Source not found');

  await recordEvent(tx, {
    actorUserId: actor.userId,
    action: 'source.update',
    targetType: 'DirectorySource',
    targetId: id,
    outcome: 'success',
    sourceIp: actor.sourceIp,
    // The changed field names, never their values: `config` holds a bind
    // DN and `bindPassword` a credential, and the audit log is readable
    // by anyone holding audit.read.
    payload: { fields: Object.keys(body).sort() },
  });
  if (body.bindPassword !== undefined) {
    await recordConnectorCredentialChanged(tx, actor.userId, 'DirectorySource', id, actor.sourceIp);
  }
  return updated;
}

/** An HR source update with its credential event. `null` when there is no such source. */
export async function applyPersonSourceUpdate(
  tx: TenantClient,
  provider: MasterKeyProvider,
  actor: SourceChangeActor,
  id: string,
  body: UpdatePersonSourceInput,
) {
  const updated = await updatePersonSource(tx, provider, id, body);
  // The credential was replaced with no audit trace at all until this
  // (backlog #52): an SFTP password or key is a credential change.
  if (updated && body.credential !== undefined) {
    await recordConnectorCredentialChanged(tx, actor.userId, 'PersonSource', id, actor.sourceIp);
  }
  return updated;
}

/** What follows the commit of an approved change in this class: the source's schedule, and token caches. */
export async function afterSourceCredentialChange(
  request: FastifyRequest,
  operation: string,
  result: unknown,
  scheduler: Scheduler | undefined,
): Promise<void> {
  if (operation === SOURCE_ROTATION_CUTOVER_OPERATION) {
    finishRotationCutOver();
    return;
  }
  if (operation !== SOURCE_CONNECTION_OPERATION && operation !== PERSON_SOURCE_CONNECTION_OPERATION) return;
  if (!scheduler) return;
  const { sourceId } = result as { sourceId: string };
  try {
    if (operation === SOURCE_CONNECTION_OPERATION) {
      const source = await request.db((tx) => tx.directorySource.findUnique({ where: { id: sourceId } }));
      if (source) await applySourceSchedule(scheduler, request.tenantId, source);
    } else {
      const source = await request.db((tx) => tx.personSource.findUnique({ where: { id: sourceId } }));
      if (source) await applyPersonSourceSchedule(scheduler, request.tenantId, source);
    }
  } catch (cause) {
    request.log.error({ err: cause, sourceId }, 'source schedule failed: the approved change was saved');
  }
}

async function heldSecret(
  tx: TenantClient,
  provider: MasterKeyProvider,
  requestId: string,
  held: boolean,
): Promise<string | undefined> {
  if (!held) return undefined;
  const secret = await getSecret(tx, provider, heldSecretName(requestId));
  if (secret === null) {
    throw new ProblemError(
      409,
      'held-secret-missing',
      'Credential not found',
      'The credential sent with this request is gone. Reject it and ask for the change again.',
    );
  }
  return secret;
}

export function buildSourceChangeHandlers(options: { keyProvider: MasterKeyProvider }): PrivilegedChangeHandlers {
  const sourceConnection: PrivilegedChangeHandler = {
    operation: SOURCE_CONNECTION_OPERATION,
    changeClass: 'source_credentials',
    revision: (tx, proposed) => sourceConnectionRevision(tx, proposed as SourceConnectionProposal),
    async apply(tx, raw, context) {
      const proposed = raw as SourceConnectionProposal;
      const bindPassword = await heldSecret(tx, options.keyProvider, context.requestId, proposed.secretHeld);
      await applySourceUpdate(
        tx,
        options.keyProvider,
        { userId: context.actorUserId, sourceIp: context.sourceIp },
        proposed.id,
        { ...proposed.patch, ...(bindPassword === undefined ? {} : { bindPassword }) },
      );
      return { sourceId: proposed.id, credentialReplaced: bindPassword !== undefined };
    },
    record: (result) => result as Record<string, unknown>,
  };

  const personSourceConnection: PrivilegedChangeHandler = {
    operation: PERSON_SOURCE_CONNECTION_OPERATION,
    changeClass: 'source_credentials',
    revision: (tx, proposed) => personSourceConnectionRevision(tx, proposed as PersonSourceConnectionProposal),
    async apply(tx, raw, context) {
      const proposed = raw as PersonSourceConnectionProposal;
      const credential = await heldSecret(tx, options.keyProvider, context.requestId, proposed.secretHeld);
      const updated = await applyPersonSourceUpdate(
        tx,
        options.keyProvider,
        { userId: context.actorUserId, sourceIp: context.sourceIp },
        proposed.id,
        { ...proposed.patch, ...(credential === undefined ? {} : { credential }) },
      ).catch((cause: unknown) => {
        if (cause instanceof PersonSourceCredentialRequiredError) {
          throw new ProblemError(400, 'credential-required', 'Credential required', cause.message, {
            errors: [{ path: 'credential', message: cause.message }],
          });
        }
        throw cause;
      });
      if (!updated) throw new ProblemError(404, 'not-found', 'Person source not found');
      return { sourceId: proposed.id, credentialReplaced: credential !== undefined };
    },
    record: (result) => result as Record<string, unknown>,
  };

  return {
    [SOURCE_CONNECTION_OPERATION]: sourceConnection,
    [PERSON_SOURCE_CONNECTION_OPERATION]: personSourceConnection,
    [SOURCE_ROTATION_CUTOVER_OPERATION]: rotationCutoverHandler(
      options.keyProvider,
      SOURCE_ROTATION_CUTOVER_OPERATION,
      'source_credentials',
      (view) => ({ rotationId: view.id, sourceId: view.systemId, status: view.status }),
    ),
  };
}
