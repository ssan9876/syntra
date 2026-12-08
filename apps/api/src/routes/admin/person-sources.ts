import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import {
  acceptHostKeyRequest,
  applyImportRunRequest,
  cancelRunRequest,
  createPersonSourceRequest,
  idParam,
  setPersonMappingsRequest,
  updatePersonSourceRequest,
  validatePersonSourceDocumentRequest,
  resolveDuplicateReviewRequest,
  unlinkPersonSourceRequest,
} from '@syntra/contracts';
import {
  BUILTIN_PERSON_SOURCE_DOCUMENTS,
  PERSON_SOURCE_TYPES,
  UnknownPersonSourceTypeError,
  personSourceConnectorFor,
  personSourceDocument,
} from '@syntra/connectors';
import {
  ASSIGNABLE_CONTRACT_FIELDS,
  ASSIGNABLE_PERSON_FIELDS,
  PERMISSIONS,
  PersonSourceCredentialRequiredError,
  PersonSourceDisabledError,
  PersonSourceOwnsPersonsError,
  UnassignableFieldError,
  applyImportRun,
  requestCancelImportRun,
  RunNotAppliableError,
  RunNotCancellableError,
  RunNotFoundError,
  applyPersonSourceSchedule,
  createPersonSource,
  deletePersonSource,
  findPersonSource,
  listImportRuns,
  listPersonSources,
  type MasterKeyProvider,
  personMappingsFor,
  personSourceOwnedCount,
  personSourceWithCredential,
  JobNotQueuedError,
  queueImportRun,
  recordEvent,
  removePersonSourceSchedule,
  setPersonMappings,
  skipImportChange,
  ImportChangeNotProposedError,
  updatePersonSource,
  listDuplicateReviews,
  resolveDuplicateReview,
  DuplicateResolutionRefusedError,
  DuplicateReviewNotFoundError,
  listPersonSourceLinks,
  unlinkPersonSourceIdentity,
  PersonSourceLinkNotFoundError,
  IDENTITY_REFERENCE_KINDS,
  createIdentityReferenceValue,
  listIdentityReferenceValues,
  setIdentityReferenceValueActive,
  type SchedulablePersonSource,
  type Scheduler,
  heldSecretName,
  isChangeClassHeld,
  putSecret,
} from '@syntra/core';
import { heldReply, holdPrivilegedChange } from '../../privileged-changes.js';
import { applyPersonSourceUpdate, PERSON_SOURCE_CONNECTION_OPERATION, personSourceConnectionRevision } from '../../source-changes.js';
import { dryRun } from '../../target-changes.js';
import { ProblemError } from '../../plugins/problem-json.js';
import { requireSession } from '../../plugins/require-session.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { confirmQuery, sourceIdQuery } from './list-query.js';

/**
 * The request shapes these routes parse that have no home in contracts.
 *
 * Module-scope and exported, rather than written inline in each handler, so
 * the OpenAPI description (`person-sources.openapi.ts`) publishes the schema
 * the handler actually parses with instead of a second copy of it.
 */
export const referenceValueListQuery = z
  .object({ kind: z.enum(IDENTITY_REFERENCE_KINDS).optional() })
  .strict();
export const createReferenceValueRequest = z
  .object({
    kind: z.enum(IDENTITY_REFERENCE_KINDS),
    value: z.string().trim().min(1).max(200),
  })
  .strict();
export const setReferenceValueActiveRequest = z.object({ active: z.boolean() }).strict();
export const duplicateReviewListQuery = z
  .object({ status: z.enum(['open', 'resolved']).default('open') })
  .strict();
export const sourceLinkListQuery = z
  .object({ personId: z.string().uuid().optional() })
  .strict();

export interface PersonSourceRouteOptions {
  keyProvider: MasterKeyProvider;
  /** Late-bound, for the reason `SourceRouteOptions` records. */
  scheduler?: () => Scheduler | null;
}

export async function registerAdminPersonSourceRoutes(
  app: FastifyInstance,
  options: PersonSourceRouteOptions,
): Promise<void> {
  const provider = options.keyProvider;

  /**
   * Brings the scheduler into line with a source that just changed.
   *
   * A scheduling failure is logged, not raised: the mutation has already
   * committed by the time this runs, so a 500 here would report a failure for
   * work that succeeded and the caller would have no way to tell which half
   * happened.
   */
  const reschedule = async (
    request: FastifyRequest,
    source: SchedulablePersonSource,
  ): Promise<void> => {
    const scheduler = options.scheduler?.();
    if (!scheduler) return;
    try {
      await applyPersonSourceSchedule(scheduler, request.tenantId, source);
    } catch (cause) {
      request.log.error(
        { err: cause, sourceId: source.id },
        'the person source was saved but could not be scheduled',
      );
    }
  };

  /** Turns the service's refusals into problems a console can act on. */
  const asProblem = (cause: unknown): never => {
    if (cause instanceof UnknownPersonSourceTypeError) {
      throw new ProblemError(400, 'unknown-source-type', 'Unknown source type', cause.message);
    }
    if (cause instanceof UnassignableFieldError) {
      throw new ProblemError(
        400,
        'unassignable-field',
        'Field cannot be mapped',
        cause.message,
        { errors: cause.fields.map((path) => ({ path, message: 'not writable by a source' })) },
      );
    }
    if (cause instanceof PersonSourceCredentialRequiredError) {
      throw new ProblemError(400, 'credential-required', 'Credential required', cause.message, {
        errors: [{ path: 'credential', message: cause.message }],
      });
    }
    if (cause instanceof PersonSourceDisabledError) {
      throw new ProblemError(409, 'source-disabled', 'This source is disabled', cause.message);
    }
    if (cause instanceof JobNotQueuedError) {
      throw new ProblemError(
        503,
        'job-not-queued',
        'Run not queued',
        `${cause.message}. The run is marked failed. Start it again when the job queue is back.`,
      );
    }
    if (cause instanceof PersonSourceOwnsPersonsError) {
      throw new ProblemError(
        409,
        'source-owns-people',
        'This source still owns people',
        cause.message,
        { persons: cause.persons },
      );
    }
    if (cause instanceof ZodError) {
      throw new ProblemError(400, 'bad-request', 'Bad Request', undefined, {
        errors: cause.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    throw cause;
  };

  app.addHook('preHandler', requireSession('admin'));

  app.get(
    '/identity-reference-values',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const query = referenceValueListQuery.parse(request.query ?? {});
      return { values: await request.db((tx) => listIdentityReferenceValues(tx, query.kind)) };
    },
  );

  app.post(
    '/identity-reference-values',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const body = createReferenceValueRequest.parse(request.body);
      const created = await request.db((tx) =>
        createIdentityReferenceValue(tx, request.session.userId, body),
      );
      return reply.code(201).send(created);
    },
  );

  app.patch(
    '/identity-reference-values/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = setReferenceValueActiveRequest.parse(request.body);
      return request.db((tx) =>
        setIdentityReferenceValueActive(tx, request.session.userId, id, body.active),
      );
    },
  );

  app.get(
    '/person-duplicate-reviews',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const query = duplicateReviewListQuery.parse(request.query ?? {});
      return { reviews: await listDuplicateReviews(request.tenantId, query.status) };
    },
  );

  app.post(
    '/person-duplicate-reviews/:id/resolve',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = resolveDuplicateReviewRequest.parse(request.body);
      try {
        return await resolveDuplicateReview(request.tenantId, id, request.session.userId, body.resolution, body.note);
      } catch (cause) {
        if (cause instanceof DuplicateReviewNotFoundError) {
          throw new ProblemError(404, 'not-found', 'Open duplicate review not found', cause.message);
        }
        if (cause instanceof DuplicateResolutionRefusedError) {
          throw new ProblemError(409, 'email-in-use', 'Email already in use', cause.message);
        }
        throw cause;
      }
    },
  );

  app.get(
    '/person-source-links',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const query = sourceLinkListQuery.parse(request.query ?? {});
      return { links: await listPersonSourceLinks(request.tenantId, query.personId) };
    },
  );

  app.delete(
    '/person-source-links/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = unlinkPersonSourceRequest.parse(request.body);
      try {
        return await unlinkPersonSourceIdentity(request.tenantId, id, request.session.userId, body.reason);
      } catch (cause) {
        if (cause instanceof PersonSourceLinkNotFoundError) {
          throw new ProblemError(404, 'not-found', 'Person source link not found', cause.message);
        }
        throw cause;
      }
    },
  );

  app.get(
    '/person-sources',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => ({ sources: await request.db((tx) => listPersonSources(tx)) }),
  );

  /**
   * What the mapping editor is allowed to write.
   *
   * Served rather than duplicated in the browser bundle so there is exactly
   * one definition: a target field the console offered but `setPersonMappings`
   * rejects is a 400 an administrator cannot act on.
   *
   * Static path, registered before `/person-sources/:id`.
   */
  app.get(
    '/person-sources/mapping-defaults',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async () => ({
      assignableFields: {
        person: ASSIGNABLE_PERSON_FIELDS,
        contract: ASSIGNABLE_CONTRACT_FIELDS,
      },
    }),
  );

  /**
   * The person source documents that ship with the product, for the "start
   * from" list of an HTTP API source. Constants, the same for every tenant,
   * with placeholders where a credential's client ID or a company name goes.
   *
   * Static path, registered before `/person-sources/:id`.
   */
  app.get(
    '/person-sources/source-documents',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async () => ({
      types: PERSON_SOURCE_TYPES,
      documents: Object.entries(BUILTIN_PERSON_SOURCE_DOCUMENTS).map(([key, document]) => ({
        key,
        name: document.name,
        document,
      })),
    }),
  );

  /**
   * Checks a person source document against the schema the connector runs.
   * Paths are relative to the document, e.g. `people.list.path`.
   */
  app.post(
    '/person-sources/source-documents/validate',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { document } = validatePersonSourceDocumentRequest.parse(request.body);
      const result = personSourceDocument.safeParse(document);
      return {
        valid: result.success,
        errors: result.success
          ? []
          : result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      };
    },
  );

  app.get(
    '/person-sources/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const source = await findPersonSource(tx, id);
        if (!source) throw new ProblemError(404, 'not-found', 'Person source not found');
        // Counted here rather than left for the delete to discover: the
        // console has to say how many people a deletion would deactivate
        // before it offers the button.
        return { ...source, owned: { persons: await personSourceOwnedCount(tx, id) } };
      });
    },
  );

  app.post(
    '/person-sources',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const body = createPersonSourceRequest.parse(request.body);
      const source = await request
        .db((tx) => createPersonSource(tx, provider, body))
        .catch(asProblem);
      await reschedule(request, source);
      return reply.code(201).send(source);
    },
  );

  app.patch(
    '/person-sources/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = updatePersonSourceRequest.parse(request.body);
      const actor = { userId: request.session.userId, sourceIp: request.ip ?? null };

      // SEPARATION OF DUTIES: where source credentials are held, an update
      // that replaces the credential or changes where it is sent is written
      // on approval. It is validated first by running it and rolling it
      // back. The credential never goes on the request: it is sealed in the
      // vault under the request's own name and deleted when the request
      // closes.
      if (
        (body.credential !== undefined || body.config !== undefined) &&
        (await request.db((tx) => isChangeClassHeld(tx, 'source_credentials')))
      ) {
        await dryRun(request, async (tx) => {
          const updated = await applyPersonSourceUpdate(tx, provider, actor, id, body);
          if (!updated) throw new ProblemError(404, 'not-found', 'Person source not found');
        }).catch(asProblem);
        const held = await request.db(async (tx) => {
          const current = await tx.personSource.findUniqueOrThrow({ where: { id }, select: { name: true } });
          const { credential, ...patch } = body;
          const proposal = { id, patch, secretHeld: credential !== undefined };
          const changes = [
            ...(credential !== undefined ? ['replace the credential'] : []),
            ...(body.config !== undefined ? ['change the connection settings'] : []),
          ];
          const row = await holdPrivilegedChange(request, tx, {
            changeClass: 'source_credentials',
            operation: PERSON_SOURCE_CONNECTION_OPERATION,
            targetType: 'PersonSource',
            targetId: id,
            summary: `HR source "${current.name}": ${changes.join(' and ')}`,
            proposed: proposal,
            baseRevision: await personSourceConnectionRevision(tx, proposal),
          });
          if (credential !== undefined) await putSecret(tx, provider, heldSecretName(row.id), credential);
          return row;
        });
        return heldReply(reply, held);
      }

      const source = await request
        .db((tx) => applyPersonSourceUpdate(tx, provider, actor, id, body))
        .catch(asProblem);
      if (!source) throw new ProblemError(404, 'not-found', 'Person source not found');
      await reschedule(request, source);
      return source;
    },
  );

  app.delete(
    '/person-sources/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { confirm } = confirmQuery.parse(request.query ?? {});
      const released = await request
        .db((tx) => deletePersonSource(tx, id, { confirm: confirm === 'true' }))
        .catch(asProblem);
      if (released === null) {
        throw new ProblemError(404, 'not-found', 'Person source not found');
      }
      const scheduler = options.scheduler?.();
      if (scheduler) await removePersonSourceSchedule(scheduler, request.tenantId, id);
      return released;
    },
  );

  /**
   * Tests the SAVED source, and reports what the server presented.
   *
   * The configuration is read from the row rather than taken from the request,
   * which is the difference between this and `/sources/test`. That endpoint
   * accepts a candidate configuration and therefore has to refuse one whose
   * transport contradicts the saved source, or a caller holding `sync.manage`
   * could point it at a socket they control and read the stored credential
   * back out of the vault. Nothing here is caller-supplied, so that path does
   * not exist: testing a different destination means saving it first.
   *
   * The connector call is made OUTSIDE `request.db`. `withTenant` is a
   * transaction on a short budget, and an SFTP connection to a host that is
   * not answering will sit there far longer -- an open transaction waiting on
   * a third party is how a connection pool is exhausted by one slow server.
   */
  app.post(
    '/person-sources/:id/test',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const prepared = await request.db(async (tx) => {
        const source = await findPersonSource(tx, id);
        if (!source) throw new ProblemError(404, 'not-found', 'Person source not found');
        const config = await personSourceWithCredential(tx, provider, id);
        if (!config) {
          throw new ProblemError(409, 'credential-missing', 'This source has no credential');
        }
        return { type: source.type, config };
      });

      const result = await personSourceConnectorFor(prepared.type).test(
        prepared.config as never,
      );

      // Recorded whether or not it matched. A key somebody saw is a fact worth
      // being able to find later, and a mismatch is the one an incident asks
      // about.
      if (result.hostKey !== undefined) {
        const hostKey = result.hostKey;
        await request.db((tx) =>
          recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'person_source.host_key_seen',
            targetType: 'PersonSource',
            targetId: id,
            outcome: 'success',
            sourceIp: request.ip ?? null,
            payload: { fingerprint: hostKey.fingerprint, status: hostKey.status },
          }),
        );
      }
      return result;
    },
  );

  /**
   * Accepting the host key the test just showed.
   *
   * Two endpoints rather than one, deliberately: `test` reports what the
   * server presented, this accepts it. Folding them together would be a test
   * that pins a key as a side effect, which is trust-on-first-use wearing a
   * diagnostic's clothing.
   *
   * The fingerprint is echoed back and compared, so an administrator confirms
   * the key they were shown rather than whatever answers when the request
   * lands. Re-pinning a DIFFERENT key is refused here: a changed key is a
   * rebuilt server or an interception, and clearing the pin is a deliberate
   * edit of the source rather than a confirmation dialog.
   */
  app.post(
    '/person-sources/:id/host-key',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { fingerprint } = acceptHostKeyRequest.parse(request.body);

      return request.db(async (tx) => {
        const source = await findPersonSource(tx, id);
        if (!source) throw new ProblemError(404, 'not-found', 'Person source not found');

        if (source.type !== 'sftpDelimited') {
          throw new ProblemError(409, 'no-host-key', 'Source has no host key', 'Only an SFTP source has a host key.');
        }
        const config = source.config as Record<string, unknown>;
        const pinned = config.hostKeyFingerprint;
        if (typeof pinned === 'string' && pinned !== '' && pinned !== fingerprint) {
          throw new ProblemError(
            409,
            'host-key-mismatch',
            'Host key does not match',
            `The source is pinned to ${pinned}; the server presented ${fingerprint}. ` +
              `If the server was rebuilt, edit the source to change the pin.`,
          );
        }

        const updated = await updatePersonSource(tx, provider, id, {
          config: { ...config, hostKeyFingerprint: fingerprint },
        }).catch(asProblem);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person_source.host_key_accepted',
          targetType: 'PersonSource',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip ?? null,
          payload: { fingerprint },
        });
        return updated;
      });
    },
  );

  app.get(
    '/person-sources/:id/mappings',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const source = await findPersonSource(tx, id);
        if (!source) throw new ProblemError(404, 'not-found', 'Person source not found');
        return { rules: await personMappingsFor(tx, id) };
      });
    },
  );

  app.put(
    '/person-sources/:id/mappings',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { mappings } = setPersonMappingsRequest.parse(request.body);
      const rules = await request
        .db(async (tx) => {
          const source = await findPersonSource(tx, id);
          if (!source) throw new ProblemError(404, 'not-found', 'Person source not found');
          return setPersonMappings(tx, id, mappings);
        })
        .catch(asProblem);
      return { rules };
    },
  );

  app.post(
    '/person-sources/:id/run',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const scheduler = options.scheduler?.();
      if (!scheduler) {
        throw new ProblemError(
          503,
          'scheduler-unavailable',
          'Background jobs are not running',
          'The run was not started. Check the API log.',
        );
      }
      // Looked up first: another tenant's source, which RLS hides, is a 404
      // rather than the run service's "no such person source" as a 500.
      const source = await request.db((tx) =>
        tx.personSource.findUnique({ where: { id }, select: { id: true } }),
      );
      if (!source) throw new ProblemError(404, 'not-found', 'Person source not found');
      const run = await queueImportRun(scheduler, request.tenantId, id).catch(asProblem);
      return reply.code(202).send(run);
    },
  );

  app.get(
    '/person-import-runs',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { sourceId } = sourceIdQuery.parse(request.query ?? {});
      return { runs: await request.db((tx) => listImportRuns(tx, sourceId)) };
    },
  );

  app.get(
    '/person-import-runs/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const run = await tx.personImportRun.findUnique({ where: { id } });
        if (!run) throw new ProblemError(404, 'not-found', 'Import run not found');
        const changes = await tx.personImportChange.findMany({
          where: { runId: id },
          orderBy: { changeType: 'asc' },
        });
        // The denominator the guard measured, so the confirming administrator
        // reads the same number the refusal was computed from.
        const owned = await personSourceOwnedCount(tx, run.sourceId);
        return { run, changes, denominators: { activePersonsFromSource: owned } };
      });
    },
  );

  app.post(
    '/person-import-runs/:id/apply',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = applyImportRunRequest.parse(request.body ?? {});
      try {
        return await applyImportRun(request.tenantId, id, {
          ...(body.only === undefined ? {} : { only: body.only }),
          ...(body.confirm === undefined ? {} : { confirm: body.confirm }),
          confirmedBy: request.session.userId,
        });
      } catch (cause) {
        if (!(cause instanceof Error)) throw cause;
        // The service refuses a blocked run by throwing. That is a conflict
        // the console can act on -- by confirming -- not a server error.
        if (cause instanceof RunNotAppliableError) {
          throw new ProblemError(409, 'run-not-appliable', 'This run cannot be applied', cause.message);
        }
        if (cause.message.includes('blocked')) {
          throw new ProblemError(409, 'run-blocked', 'This run is blocked', cause.message);
        }
        // And a run id that names nothing is the caller's mistake, not this
        // server's. Left alone it answered 500, which tells an operator to go
        // and look at the logs for a request that was simply wrong.
        if (cause.message.startsWith('no such import run')) {
          throw new ProblemError(404, 'not-found', 'Import run not found');
        }
        throw cause;
      }
    },
  );

  /**
   * Asks an import run to stop, under SYNC_MANAGE — the permission that runs
   * and applies one. Cancelled at once when queued or waiting for review; a
   * run reading the file or applying changes stops at its next checkpoint,
   * between two changes. Open duplicate reviews on a cancelled run are closed.
   */
  app.post(
    '/person-import-runs/:id/cancel',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      cancelRunRequest.parse(request.body ?? {});
      try {
        return await request.db(async (tx) => {
          const result = await requestCancelImportRun(tx, id, {
            userId: request.session.userId,
            sourceIp: request.ip,
          });
          const run = await tx.personImportRun.findUniqueOrThrow({ where: { id } });
          return { ...result, run };
        });
      } catch (cause) {
        if (cause instanceof RunNotFoundError) {
          throw new ProblemError(404, 'not-found', 'Import run not found');
        }
        if (cause instanceof RunNotCancellableError) {
          throw new ProblemError(409, 'run-not-cancellable', 'This run has already finished', cause.message);
        }
        throw cause;
      }
    },
  );

  app.post(
    '/person-import-runs/:runId/changes/:id/skip',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { runId, id } = z.object({ runId: z.string().uuid(), id: z.string().uuid() }).parse(request.params);
      return request.db(async (tx) => {
        // Checked rather than left to Prisma's update, whose "record not
        // found" surfaces as a 500 -- which sends an operator to the logs for
        // a request that was simply wrong. And checked against the RUN in the
        // path: the tenant-isolation probe found `:runId` was never read, so
        // any run's path -- another tenant's included -- skipped this change.
        const change = await tx.personImportChange.findFirst({ where: { id, runId } });
        if (!change) throw new ProblemError(404, 'not-found', 'Change not found');
        try {
          return await skipImportChange(tx, id, { userId: request.session.userId, sourceIp: request.ip });
        } catch (cause) {
          if (cause instanceof ImportChangeNotProposedError) {
            throw new ProblemError(409, 'change-not-proposed', 'Change cannot be skipped', cause.message);
          }
          throw cause;
        }
      });
    },
  );
}
