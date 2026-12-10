import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  createScimSourceRequest,
  createSourceRequest,
  deleteSourceQuery,
  idParam,
  setMappingsRequest,
  testConnectionRequest,
  updateSourceRequest,
} from '@syntra/contracts';
import {
  ldapConfigSchema,
  ldapConnector,
  type SchemaDescriptor,
} from '@syntra/connectors';
import {
  ASSIGNABLE_FIELDS,
  DEFAULT_MAPPINGS,
  PERMISSIONS,
  SourceCountsChangedError,
  SourceOwnsObjectsError,
  applySourceSchedule,
  createScimSource,
  createSource,
  deleteSource,
  findSource,
  listSources,
  type MasterKeyProvider,
  mappingsFor,
  ownedObjectCounts,
  JobNotQueuedError,
  queueRun,
  SourceDisabledError,
  recordEvent,
  removeSourceSchedule,
  setMappings,
  sourceWithPassword,
  type MappingRule,
  type SchedulableSource,
  type Scheduler,
  heldSecretName,
  isChangeClassHeld,
  putSecret,
} from '@syntra/core';
import { heldReply, holdPrivilegedChange } from '../../privileged-changes.js';
import { applySourceUpdate, SOURCE_CONNECTION_OPERATION, sourceConnectionRevision } from '../../source-changes.js';
import { dryRun } from '../../target-changes.js';
import { ProblemError } from '../../plugins/problem-json.js';
import { requireSession } from '../../plugins/require-session.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { confirmQuery } from './list-query.js';

/**
 * The contract's acknowledgement counts, with the same `confirm` every other
 * destructive route reads. `merge` takes the strictness of its argument, so an
 * unknown key is refused here as it is there.
 */
export const deleteQuery = deleteSourceQuery.omit({ confirm: true }).merge(confirmQuery);

export interface SourceRouteOptions {
  keyProvider: MasterKeyProvider;
  /**
   * Late-bound on purpose. The scheduler talks to pg-boss and is started
   * after the app is built — and it is allowed to fail to start without
   * keeping the API down — so these routes ask for it when they need it
   * rather than being handed one at registration.
   */
  scheduler?: () => Scheduler | null;
}

export async function registerAdminSourceRoutes(
  app: FastifyInstance,
  options: SourceRouteOptions,
): Promise<void> {
  const provider = options.keyProvider;

  /**
   * Brings the scheduler into line with a source that just changed.
   *
   * Without this a source created with a cron expression was not scheduled
   * until the process restarted, since `scheduleAllSyncSources` runs once at
   * boot and nothing else touched the scheduler.
   *
   * A scheduling failure is logged, not raised. The mutation has already
   * committed by the time this runs, so a 500 here would report a failure for
   * work that succeeded, and the caller would have no way to tell which half
   * happened. The same reasoning `scheduleAllSyncSources` uses at boot: an
   * unscheduled source is worse than a scheduled one and better than a lie
   * about what was saved.
   */
  const reschedule = async (
    request: FastifyRequest,
    source: SchedulableSource,
  ): Promise<void> => {
    const scheduler = options.scheduler?.();
    if (!scheduler) return;
    try {
      await applySourceSchedule(scheduler, request.tenantId, source);
    } catch (cause) {
      request.log.error(
        { err: cause, sourceId: source.id },
        'the source was saved but could not be scheduled',
      );
    }
  };

  app.addHook('preHandler', requireSession('admin'));

  app.get(
    '/sources',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => ({ sources: await request.db((tx) => listSources(tx)) }),
  );

  /**
   * What the mapping editor starts from, and what it is allowed to write.
   *
   * Served rather than duplicated in the browser bundle so there is exactly
   * one definition of both: a default the console disagreed with would seed a
   * mapping the server then refuses, and a target field the console offered
   * but `setMappings` rejects is a 400 an administrator cannot act on.
   *
   * Static path, and registered before `/sources/:id` — find-my-way prefers a
   * static segment over a parametric one regardless of order, but the reading
   * order should not depend on knowing that.
   */
  app.get(
    '/sources/mapping-defaults',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async () => ({
      flavours: DEFAULT_MAPPINGS,
      assignableFields: ASSIGNABLE_FIELDS,
    }),
  );

  app.get(
    '/sources/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);

      return request.db(async (tx) => {
        const source = await findSource(tx, id);
        if (!source) throw new ProblemError(404, 'not-found', 'Source not found');

        // Counted here rather than left for the delete to discover, because
        // the console has to say how many accounts a deletion would
        // deactivate *before* it offers the button. `DELETE` refuses without
        // `?confirm=true` and returns the same numbers on the 409, but a
        // refusal an administrator has to trigger to read is a worse way to
        // learn the size of what they are about to do.
        return { ...source, owned: await ownedObjectCounts(tx, id) };
      });
    },
  );

  app.get(
    '/sources/:id/mappings',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);

      return request.db(async (tx) => {
        const source = await findSource(tx, id);
        if (!source) throw new ProblemError(404, 'not-found', 'Source not found');
        return { rules: await mappingsFor(tx, id) };
      });
    },
  );

  /**
   * Tests a connection that has not been saved, and reports what it found.
   *
   * Spec section 11 asks for the test to happen *before* anything is written,
   * and success criterion 1 asks the product to "report what object classes
   * and attributes it found" — so this answers the counts from `test()` and
   * the descriptor from `discoverSchema()`, which until now had no caller
   * outside its own test.
   *
   * Both calls are made **outside** `request.db`. `withTenant` is
   * `prisma.$transaction(fn)` on a five-second budget, and an LDAP connection
   * to a host that is not answering will sit there far longer than that: an
   * open transaction waiting on a third party is how a connection pool is
   * exhausted by one slow directory. The vault read is its own short
   * transaction, closed before the socket is opened.
   *
   * A failed connection is a result, not a server error. A malformed
   * configuration is the caller's mistake and comes back as a 400 from
   * `ldapConfigSchema` with the offending field named, which is what lets the
   * editor mark the field rather than shrug.
   *
   * ## Borrowing the stored credential does not mean borrowing it for anywhere
   *
   * A request naming `sourceId` without a password is asking Syntra to fetch
   * the bind password out of the vault and send it somewhere. Where, is the
   * whole question. Splicing the vault entry into the caller's configuration
   * verbatim would let anyone holding `sync.manage` read the credential back
   * out of the vault by pointing `url` at a socket they control — in cleartext
   * with `tlsMode: "plain"` — in one request that changes nothing and would
   * therefore leave nothing behind to notice.
   *
   * So the transport is taken from the **saved source**, not from the request,
   * and a request that contradicts it is refused rather than quietly
   * corrected: silently testing an address other than the one on screen is its
   * own kind of lie. Testing a different destination is still allowed — it
   * just costs the password, which is exactly the proof of possession that was
   * missing.
   */
  app.post(
    '/sources/test',
    // SYNC_MANAGE, not SYNC_READ: this opens a connection to any host the
    // caller names, which is a capability worth restricting to the people who
    // are allowed to configure sources anyway.
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const body = testConnectionRequest.parse(request.body);

      // Parsed here rather than left to the connector, because the guard below
      // has to compare resolved values: `tlsMode` left out is derived from the
      // URL scheme, and `rejectUnauthorized` left out is true.
      const requested = ldapConfigSchema.parse(body.config);

      /** Recorded whatever happens, including when the request is refused. */
      const audit = async (
        outcome: 'success' | 'failure',
        detail: Record<string, unknown>,
      ) => {
        await request.db((tx) =>
          recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'source.test',
            targetType: 'DirectorySource',
            targetId: body.sourceId ?? null,
            outcome,
            sourceIp: request.ip,
            // Where a connection was attempted and how it was protected. The
            // bind DN is left out as the rest of this file leaves it out, and
            // the password never appears anywhere near here.
            payload: {
              url: requested.url,
              tlsMode: requested.tlsMode,
              rejectUnauthorized: requested.rejectUnauthorized,
              usedStoredCredential: body.bindPassword === undefined,
              ...detail,
            },
          }),
        );
      };

      let bindPassword = body.bindPassword;
      if (bindPassword === undefined && body.sourceId !== undefined) {
        // An editor changing a search base must not have to re-type the
        // credential, and the browser is never handed it to send back. So the
        // saved source's vault entry stands in, named by id.
        const saved = await request.db((tx) =>
          sourceWithPassword(tx, provider, body.sourceId!),
        );
        if (!saved) throw new ProblemError(404, 'not-found', 'Source not found');

        const changed = (
          [
            ['url', saved.url.trim(), requested.url.trim()],
            ['tlsMode', saved.tlsMode, requested.tlsMode],
            [
              'rejectUnauthorized',
              String(saved.rejectUnauthorized),
              String(requested.rejectUnauthorized),
            ],
          ] as const
        ).find(([, was, now]) => was !== now);

        if (changed) {
          await audit('failure', { refused: 'transport-changed', field: changed[0] });
          throw new ProblemError(
            400,
            'transport-changed',
            'Re-enter the bind password',
            `${changed[0]} changed from "${changed[1]}" to "${changed[2]}". ` +
              `Enter the password to test the new destination.`,
            {
              errors: [
                {
                  path: changed[0],
                  message:
                    'changed; enter the bind password again to test',
                },
              ],
            },
          );
        }

        bindPassword = saved.bindPassword;
      }
      if (bindPassword === undefined) {
        throw new ProblemError(
          400,
          'bad-request',
          'Bad Request',
          'Send a bind password or name a saved source.',
        );
      }

      const config = { ...requested, bindPassword };
      const result = await ldapConnector.test(config);
      if (!result.ok) {
        await audit('failure', { reason: 'connection-failed' });
        return { ...result, schema: null };
      }

      // Only after a successful bind, and never fatal: the counts are the
      // answer to "can Syntra reach this directory", and failing the whole
      // test because a schema sample came back badly would answer a narrower
      // question than the one that was asked.
      let schema: SchemaDescriptor | null = null;
      try {
        schema = await ldapConnector.discoverSchema(config);
      } catch (cause) {
        request.log.warn(
          { err: cause },
          'the connection succeeded but the schema could not be sampled',
        );
      }

      await audit('success', {});
      return { ...result, schema };
    },
  );

  app.post(
    '/sources',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const body = createSourceRequest.parse(request.body);

      const source = await request.db(async (tx) => {
        // The same pre-check `PATCH` does, for the same reason: without it the
        // unique index on (tenantId, name) surfaces as a bare 500, and an
        // administrator retyping a name they already used gets no idea why.
        // Not a substitute for the constraint — two simultaneous creates can
        // still race past this under READ COMMITTED, and the index is what
        // makes that a failed request rather than two sources with one name.
        const clash = await tx.directorySource.findFirst({
          where: { name: body.name },
        });
        if (clash) {
          throw new ProblemError(
            409,
            'conflict',
            'Conflict',
            `a source is already named ${body.name}`,
          );
        }

        const created = await createSource(tx, provider, body);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'source.create',
          targetType: 'DirectorySource',
          targetId: created.id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { name: created.name },
        });
        return created;
      });

      // Immediately, not at the next restart.
      await reschedule(request, source);

      // The row carries only the secret's name; the password itself is in the
      // vault and is never echoed.
      return reply.status(201).send(source);
    },
  );

  // The source inbound SCIM writes into (routes/scim). Nothing else made one:
  // `POST /sources` makes LDAP sources only, so every SCIM write answered 409.
  app.post(
    '/sources/scim',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const body = createScimSourceRequest.parse(request.body);

      const source = await request.db(async (tx) => {
        const clash = await tx.directorySource.findFirst({ where: { name: body.name } });
        if (clash) {
          throw new ProblemError(409, 'conflict', 'Conflict', `a source is already named ${body.name}`);
        }
        // SCIM refuses to choose between two (routes/scim/users.ts), so a
        // second one would stop every SCIM write.
        const existing = await tx.directorySource.findFirst({ where: { type: 'scim' } });
        if (existing) {
          throw new ProblemError(
            409,
            'scim-source-exists',
            'SCIM source exists',
            `SCIM source "${existing.name}" already exists.`,
          );
        }

        const created = await createScimSource(tx, { name: body.name });
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'source.create',
          targetType: 'DirectorySource',
          targetId: created.id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { name: created.name, type: 'scim' },
        });
        return created;
      });

      return reply.status(201).send(source);
    },
  );

  app.patch(
    '/sources/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = updateSourceRequest.parse(request.body);
      const actor = { userId: request.session.userId, sourceIp: request.ip };

      // SEPARATION OF DUTIES: where source credentials are held, an update
      // that replaces the bind password or changes where it is sent is
      // written on approval. It is validated first by running it and rolling
      // it back. The password never goes on the request: it is sealed in the
      // vault under the request's own name and deleted when the request
      // closes.
      if (
        (body.bindPassword !== undefined || body.config !== undefined) &&
        (await request.db((tx) => isChangeClassHeld(tx, 'source_credentials')))
      ) {
        await dryRun(request, (tx) => applySourceUpdate(tx, provider, actor, id, body));
        const held = await request.db(async (tx) => {
          const current = await tx.directorySource.findUniqueOrThrow({ where: { id }, select: { name: true } });
          const { bindPassword, ...patch } = body;
          const proposal = { id, patch, secretHeld: bindPassword !== undefined };
          const changes = [
            ...(bindPassword !== undefined ? ['replace the credential'] : []),
            ...(body.config !== undefined ? ['change the connection settings'] : []),
          ];
          const row = await holdPrivilegedChange(request, tx, {
            changeClass: 'source_credentials',
            operation: SOURCE_CONNECTION_OPERATION,
            targetType: 'DirectorySource',
            targetId: id,
            summary: `Directory source "${current.name}": ${changes.join(' and ')}`,
            proposed: proposal,
            baseRevision: await sourceConnectionRevision(tx, proposal),
          });
          if (bindPassword !== undefined) await putSecret(tx, provider, heldSecretName(row.id), bindPassword);
          return row;
        });
        return heldReply(reply, held);
      }

      const source = await request.db((tx) => applySourceUpdate(tx, provider, actor, id, body));

      await reschedule(request, source);

      return source;
    },
  );

  app.delete(
    '/sources/:id',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const { confirm, ackUsers, ackGroups, ackOrgUnits } = deleteQuery.parse(
        request.query ?? {},
      );

      // All three or none: a partial acknowledgement would check some of the
      // numbers the caller was shown and quietly ignore the rest.
      const acknowledged =
        ackUsers !== undefined &&
        ackGroups !== undefined &&
        ackOrgUnits !== undefined
          ? { users: ackUsers, groups: ackGroups, orgUnits: ackOrgUnits }
          : undefined;

      await request.db(async (tx) => {
        let released;
        try {
          released = await deleteSource(tx, id, { confirm: confirm === 'true', acknowledged });
        } catch (cause) {
          if (cause instanceof SourceCountsChangedError) {
            // The same 409 shape as the unconfirmed case, because it is the
            // same conversation: here are the numbers, ask me again.
            throw new ProblemError(
              409,
              'source-counts-changed',
              'Counts changed',
              cause.message,
              { owned: cause.counts },
            );
          }
          if (cause instanceof SourceOwnsObjectsError) {
            // 409, and the counts, because this is not a refusal to act — it
            // is the same act awaiting a decision, and the decision needs the
            // numbers behind it.
            throw new ProblemError(
              409,
              'source-owns-directory-objects',
              'Confirmation required',
              cause.message,
              { owned: cause.counts },
            );
          }
          throw cause;
        }
        if (!released) throw new ProblemError(404, 'not-found', 'Source not found');

        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'source.delete',
          targetType: 'DirectorySource',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          // What was deactivated is the part of this worth being able to look
          // up later; the source row itself is gone.
          payload: { deactivated: released },
        });
      });

      const scheduler = options.scheduler?.();
      if (scheduler) {
        try {
          await removeSourceSchedule(scheduler, request.tenantId, id);
        } catch (cause) {
          request.log.error(
            { err: cause, sourceId: id },
            'the source was deleted but its schedule could not be removed',
          );
        }
      }

      return reply.status(204).send();
    },
  );

  app.put(
    '/sources/:id/mappings',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { rules } = setMappingsRequest.parse(request.body);

      await request.db(async (tx) => {
        try {
          await setMappings(tx, id, rules as MappingRule[]);
        } catch (cause) {
          throw new ProblemError(
            400,
            'invalid-mappings',
            'Invalid mappings',
            cause instanceof Error ? cause.message : undefined,
          );
        }
      });

      return { rules: await request.db((tx) => mappingsFor(tx, id)) };
    },
  );

  app.post(
    '/sources/:id/test',
    { preHandler: requirePermission(PERMISSIONS.SYNC_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const config = await request.db((tx) =>
        sourceWithPassword(tx, provider, id),
      );
      if (!config) throw new ProblemError(404, 'not-found', 'Source not found');

      // A failed connection is a result, not a server error: the operator
      // needs the message, not a 500.
      const result = await ldapConnector.test(config);

      // AUDITED, like `/sources/test` beside it. This route opens a connection
      // to a configured directory with the stored bind credential, and the
      // outcome is exactly the thing somebody looks for when a source starts
      // failing -- a run of refusals here is how a rotated bind password is
      // noticed. Its sibling recorded every attempt including the refused
      // ones; this one recorded nothing at all.
      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'source.test',
          targetType: 'DirectorySource',
          targetId: id,
          outcome: result.ok ? 'success' : 'failure',
          sourceIp: request.ip,
          // The same fields the unsaved variant records, minus the ones it
          // only has because the caller typed them. The bind DN is left out as
          // the rest of this file leaves it out, and the password appears
          // nowhere near here.
          payload: {
            url: config.url,
            tlsMode: config.tlsMode,
            rejectUnauthorized: config.rejectUnauthorized,
            usedStoredCredential: true,
            message: result.message,
          },
        }),
      );

      return result;
    },
  );

  app.post(
    '/sources/:id/run',
    { preHandler: requirePermission(PERMISSIONS.SYNC_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const scheduler = options.scheduler?.();
      if (!scheduler) {
        // 503 rather than falling back to running it here. The same failure
        // that leaves this null means no scheduled sync is running for any
        // source in any tenant, and quietly doing the work inline would hide a
        // broken deployment behind a button that still appears to work.
        throw new ProblemError(
          503,
          'scheduler-unavailable',
          'Background jobs are not running',
          'The job scheduler did not start, so no syncs run. Check the API log.',
        );
      }
      // ENQUEUED, not performed. A directory read is network-bound and has no
      // time limit of its own; performing it inside the request holds a
      // connection open for the length of it, which is the shape that outlasts
      // a proxy timeout — the browser is told it failed while the run carries
      // on, and the operator's next move is to press the button again.
      // Looked up first, so an id that is not this tenant's source -- another
      // tenant's, which RLS hides, or none -- is a 404 and not the 500 the
      // run service's "no such source" became.
      const source = await request.db((tx) =>
        tx.directorySource.findUnique({ where: { id }, select: { id: true } }),
      );
      if (!source) throw new ProblemError(404, 'not-found', 'Source not found');
      try {
        const run = await queueRun(scheduler, request.tenantId, id);
        return reply.status(202).send(run);
      } catch (cause) {
        if (cause instanceof JobNotQueuedError) {
          throw new ProblemError(
            503,
            'job-not-queued',
            'Run not queued',
            `${cause.message}. The run is marked failed. Start it again when the job queue is back.`,
          );
        }
        if (cause instanceof SourceDisabledError) {
          throw new ProblemError(
            409,
            'source-disabled',
            'Source is disabled',
            'Enable the source, then start the run.',
          );
        }
        throw cause;
      }
    },
  );
}
