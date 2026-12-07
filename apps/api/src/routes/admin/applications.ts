import type { FastifyInstance } from 'fastify';
import type { TenantClient } from '@syntra/db';
import {
  applicationIconRequest,
  assignApplicationRequest,
  assignmentParams,
  catalogCreateRequest,
  catalogCreateResponse,
  catalogTemplateRequest,
  createApplicationRequest,
  deleteApplicationRequest,
  deleteApplicationResponse,
  idParam,
  updateApplicationRequest,
} from '@syntra/contracts';
import {
  ApplicationIconRefusedError,
  CatalogTemplateNameTakenError,
  CatalogVariableMissingError,
  EntityIdTakenError,
  PERMISSIONS,
  STEP_UP_MAX_AGE_MS,
  UnknownCatalogEntryError,
  assignApplication,
  catalogDraftFromApplication,
  createApplicationFromDefinition,
  createCatalogTemplate,
  deleteCatalogTemplate,
  renderEntry,
  resolveCatalogEntry,
  createApplication,
  deleteApplication,
  ensureActiveKey,
  findApplication,
  findAssignment,
  hasPermission,
  isRecentElevation,
  type MasterKeyProvider,
  listCatalogWithTemplates,
  listApplications,
  listAssignments,
  recordEvent,
  setApplicationIcon,
  toApplicationView,
  unassignApplication,
  updateApplication,
} from '@syntra/core';
import { ProblemError } from '../../plugins/problem-json.js';
import { requirePermission } from '../../plugins/require-permission.js';
import { requireSession } from '../../plugins/require-session.js';
import { tenantProtocolIdentity } from '../protocol-identity.js';

/**
 * Drops explicit `undefined` values from a parsed partial request body.
 *
 * `updateApplicationRequest` is `createApplicationRequest.partial()`, so zod
 * infers `name` as `string | undefined` even though the service's
 * `Partial<CreateApplicationInput>` declares it as an omittable `string` —
 * `exactOptionalPropertyTypes` treats "present and undefined" as a different
 * thing from "absent", and only the latter satisfies the service's type. The
 * omission is also the right runtime behaviour: an update body that did not
 * mention a field must leave it alone, not overwrite it with undefined.
 */
function withoutUndefined<T extends Record<string, unknown>>(
  input: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) out[key] = value;
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export interface AdminApplicationRouteOptions {
  /** Unseals the tenant's SAML signing key. See the catalog route below. */
  keyProvider: MasterKeyProvider;
  publicUrl: string;
}

export async function registerAdminApplicationRoutes(
  app: FastifyInstance,
  options: AdminApplicationRouteOptions,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));
  const provider = options.keyProvider;

  app.get(
    '/applications',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    // Each row carries `icon` (`ApplicationIconView`) in place of the icon
    // bookkeeping columns � the console draws the URL and never sees bytes.
    async (request) => ({
      applications: (await request.db((tx) => listApplications(tx))).map(toApplicationView),
    }),
  );

  /**
   * The catalog: which applications Syntra knows how to configure.
   *
   * `ACCESS_READ`, and a constant — identical for every tenant, carrying no
   * credential and no tenant data. It is served rather than bundled into the
   * console so that the list the form offers and the list the service accepts
   * are the same list.
   *
   * The console offers SP metadata import FIRST, where the service provider
   * publishes any: that is exact, carries the certificates and cannot go
   * stale. This is for the many SaaS applications that publish none.
   */
  app.get(
    '/catalog',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => ({ entries: await request.db((tx) => listCatalogWithTemplates(tx)) }),
  );

  app.post(
    '/applications/from-catalog',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const body = catalogCreateRequest.parse(request.body);

      // The SIGNING KEY, before the transaction, exactly as
      // `registerAdminProtocolRoutes` does for `PUT /applications/:id/saml`.
      //
      // Writing a `SamlConfig` is the moment a tenant commits to being an
      // identity provider. `createFromCatalog` calls the bare
      // `upsertSamlConfig` because it runs inside one transaction and RSA-2048
      // generation has no business in Prisma's 5000 ms budget — so the seam
      // `saveSamlConfig` provides has to be honoured here instead. Without it a
      // tenant whose FIRST SAML application comes from the catalog has no key,
      // and every sign-in dead-ends at 409 `saml-no-key` with nothing
      // self-healing it. `ensureActiveKey` is idempotent, so every call after
      // the first is a single read.
      //
      // Only for a SAML entry: a tenant that registers only OIDC clients has
      // no business holding a SAML key, and the OIDC provider establishes its
      // own at request time (`oidc-op.ts`).
      // Resolved HERE, with its own refusal, because this lookup now happens
      // BEFORE `createFromCatalog` and therefore before the `.catch` below
      // that maps its errors. Left unmapped, an unknown key threw out of the
      // route as a 500 — the 404 the service raises by name never reached the
      // handler that turns it into one.
      const entry = await request.db(async (tx) => {
        try {
          return await resolveCatalogEntry(tx, body.key);
        } catch (cause) {
          if (cause instanceof UnknownCatalogEntryError) {
            throw new ProblemError(
              404,
              'unknown-catalog-entry',
              'No such application',
              cause.message,
            );
          }
          throw cause;
        }
      });

      if (entry.saml) {
        const tenant = await request.db((tx) =>
          tx.tenant.findUniqueOrThrow({ where: { id: request.tenantId } }),
        );
        const identity = tenantProtocolIdentity(
          { primaryDomain: tenant.primaryDomain },
          options.publicUrl,
        );
        await ensureActiveKey(request.tenantId, provider, 'saml', {
          commonName: identity.acsHost,
        });
      }

      const created = await request
        .db((tx) => createApplicationFromDefinition(tx, renderEntry(entry, body.variables, body.name)))
        .catch((cause: unknown) => {
          // Three named refusals, each of which the form can act on. Anything
          // else is a fault and goes up to the problem-json handler as a 500 —
          // catching everything is how a lost connection comes to read as a
          // duplicate entity ID.
          if (cause instanceof UnknownCatalogEntryError) {
            throw new ProblemError(404, 'unknown-catalog-entry', 'No such application', cause.message);
          }
          if (cause instanceof CatalogVariableMissingError) {
            throw new ProblemError(
              400,
              'missing-value',
              'Missing value',
              cause.message,
            );
          }
          if (cause instanceof EntityIdTakenError) {
            // 409, and the message names the application already holding it
            // and what to do about it.
            throw new ProblemError(409, 'entity-id-taken', 'Already registered', cause.message);
          }
          throw cause;
        });

      await request.db((tx) =>
        recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'access.application_created',
          targetType: 'Application',
          targetId: created.applicationId,
          outcome: 'success',
          sourceIp: request.ip,
          // The entry it came from, so the trail says this was a catalog
          // registration rather than a hand-built one. Never the secret.
          payload: { catalogKey: body.key, slug: created.slug, protocol: created.protocol },
        }),
      );

      return reply.status(201).send(catalogCreateResponse.parse(created));
    },
  );

  /** Saves a tenant's own catalog entry. */
  app.post(
    '/catalog/templates',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const body = catalogTemplateRequest.parse(request.body);
      const entry = await request
        .db(async (tx) => {
          const created = await createCatalogTemplate(tx, body as never, request.session.userId);
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'access.catalog_template_created',
            targetType: 'CatalogTemplate',
            targetId: created.key.slice('custom-'.length),
            outcome: 'success',
            sourceIp: request.ip,
            payload: { name: created.name, protocol: created.saml ? 'saml' : created.oidc ? 'oidc' : 'bookmark' },
          });
          return created;
        })
        .catch((cause: unknown) => {
          if (cause instanceof CatalogTemplateNameTakenError) {
            throw new ProblemError(409, 'conflict', 'Name in use', undefined, {
              errors: [{ path: 'name', message: cause.message }],
            });
          }
          throw cause;
        });
      return reply.status(201).send({ ...entry, source: 'tenant' });
    },
  );

  /** Applications made from the entry keep their configuration. */
  app.delete(
    '/catalog/templates/:id',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      await request.db(async (tx) => {
        const row = await tx.catalogTemplate.findUnique({ where: { id }, select: { name: true } });
        if ((await deleteCatalogTemplate(tx, id)) === 0) return;
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'access.catalog_template_deleted',
          targetType: 'CatalogTemplate',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { name: row?.name ?? null },
        });
      });
      return reply.status(204).send();
    },
  );

  /**
   * One application, as the list reports each row. 404 for an id this tenant
   * does not have, including one just deleted.
   */
  app.get(
    '/applications/:id',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const application = await request.db((tx) => findApplication(tx, id));
      if (!application) throw new ProblemError(404, 'not-found', 'Application not found');
      return toApplicationView(application);
    },
  );

  /** A catalog entry pre-filled from this application, for "Save as catalog entry". */
  app.get(
    '/applications/:id/catalog-draft',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const draft = await request.db((tx) => catalogDraftFromApplication(tx, id));
      if (!draft) throw new ProblemError(404, 'not-found', 'No such application');
      return draft;
    },
  );

  app.post(
    '/applications',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const body = createApplicationRequest.parse(request.body);

      const created = await request.db(async (tx) => {
        let application;
        try {
          application = await createApplication(tx, body);
        } catch (error) {
          // Only the conflict the service raises by name. Catching everything
          // told an administrator that a lost connection or a constraint they
          // have never heard of was their own duplicate slug — and echoed the
          // driver's message into `detail` to prove it. A fault is a fault:
          // it goes up, and the problem-json handler answers 500.
          if (error instanceof Error && /slug already exists/i.test(error.message)) {
            throw new ProblemError(
              409,
              'slug-taken',
              'Slug already in use',
              error.message,
            );
          }
          throw error;
        }
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'application.create',
          targetType: 'Application',
          targetId: application.id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { slug: application.slug, name: application.name },
        });
        return application;
      });

      return reply.status(201).send(toApplicationView(created));
    },
  );

  app.put(
    '/applications/:id',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = updateApplicationRequest.parse(request.body);

      return request.db(async (tx) => {
        const existing = await findApplication(tx, id);
        if (!existing) throw new ProblemError(404, 'not-found', 'Application not found');

        const updated = await updateApplication(tx, id, withoutUndefined(body));
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'application.update',
          targetType: 'Application',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { slug: updated.slug, status: updated.status },
        });
        return toApplicationView(updated);
      });
    },
  );

  /**
   * Deleting an application, permanently. See `access/application-delete.ts`
   * for what goes, what stays and why; this handler is the gate in front of it.
   *
   * The strictest gate any delete here has, because it is the one whose effect
   * lands on people who are not in the room: every user assigned the
   * application loses single sign-on to it the moment this commits, and the
   * tokens its relying party holds stop working. So, as for the tenant-wide
   * session revoke and sending login info:
   *
   *  - `access.manage`, the permission that created it;
   *  - a console session elevated within `STEP_UP_MAX_AGE_MS` -- a stolen
   *    console session that could press this is an outage for one application
   *    on demand, and the freshly re-run password and factors are the proof it
   *    is the administrator;
   *  - a machine token, which cannot elevate, only when its account holds
   *    `access.delete` and its own scopes name it explicitly;
   *  - the application's NAME typed back (`deleteApplicationRequest`).
   *
   * `status: 'inactive'` (Retire) is the reversible option and stays the one
   * the console offers first. This is for the case retiring cannot solve: an
   * entity ID, client_id or slug that must be freed to register it again.
   *
   * Refusals that concern a real application of this tenant are audited as
   * failures. A missing or foreign id is not: there is nothing of this tenant's
   * to attribute it to, and recording another tenant's id would be writing it
   * into this tenant's log.
   */
  app.delete(
    '/applications/:id',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = deleteApplicationRequest.parse(request.body ?? {});

      // A TOKEN cannot step up. It deletes only when its account holds
      // `access.delete` AND its own scopes name it: an empty scope list (the
      // account's full authority) does not count for this one operation, so
      // a token minted for reads and edits never gains it by accident.
      if (request.session.viaToken) {
        const scoped = request.session.tokenScopes.includes(PERMISSIONS.ACCESS_DELETE);
        const held = scoped && (await request.db((tx) => hasPermission(tx, request.session.userId, PERMISSIONS.ACCESS_DELETE)));
        if (!held) {
          await request.db(async (tx) => {
            const existing = await findApplication(tx, id);
            if (!existing) return;
            await recordEvent(tx, {
              actorUserId: request.session.userId,
              action: 'application.deleted',
              targetType: 'Application',
              targetId: id,
              outcome: 'failure',
              sourceIp: request.ip,
              payload: { reason: 'token_scope_missing', name: existing.name },
            });
          });
          throw new ProblemError(
            403,
            'forbidden',
            'Forbidden',
            `API token lacks the ${PERMISSIONS.ACCESS_DELETE} scope.`,
          );
        }
      } else if (!isRecentElevation(request.session)) {
        await request.db(async (tx) => {
          const existing = await findApplication(tx, id);
          if (!existing) return;
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'application.deleted',
            targetType: 'Application',
            targetId: id,
            outcome: 'failure',
            sourceIp: request.ip,
            payload: { reason: 'step_up_required', name: existing.name },
          });
        });
        throw new ProblemError(
          403,
          'step-up-required',
          'Confirm it is you first',
          `Deleting an application needs a console session from the last ${STEP_UP_MAX_AGE_MS / 60_000} minutes. Elevate again, then retry.`,
        );
      }

      const outcome = await request.db(async (tx) => {
        const result = await deleteApplication(tx, {
          applicationId: id,
          confirm: body.confirm,
          actorUserId: request.session.userId,
          sourceIp: request.ip,
        });
        if (!result.ok && result.reason !== 'not_found') {
          await recordEvent(tx, {
            actorUserId: request.session.userId,
            action: 'application.deleted',
            targetType: 'Application',
            targetId: id,
            outcome: 'failure',
            sourceIp: request.ip,
            // Never the text that was typed: it is not evidence of anything,
            // and a mistyped name can be somebody's password pasted into the
            // wrong box.
            payload:
              result.reason === 'in_use'
                ? {
                    reason: 'in_use',
                    products: result.products,
                    liveGrants: result.liveGrants,
                    liveSshCertificates: result.liveSshCertificates,
                  }
                : { reason: result.reason },
          });
        }
        return result;
      });

      if (!outcome.ok) {
        switch (outcome.reason) {
          case 'not_found':
            // A second delete lands here too: the first one removed the row.
            throw new ProblemError(404, 'not-found', 'Application not found');
          case 'confirm_mismatch':
            throw new ProblemError(
              400,
              'confirm-mismatch',
              'Name does not match',
              "Type the application's name exactly as shown.",
              { errors: [{ path: 'confirm', message: "Type the name exactly as shown" }] },
            );
          case 'in_use': {
            const products = outcome.products.map((p) => `"${p}"`).join(', ');
            const parts = [
              outcome.products.length > 0 ? `catalog products grant it (${products})` : null,
              outcome.liveGrants > 0
                ? `${outcome.liveGrants} live access grant${outcome.liveGrants === 1 ? '' : 's'} still hold it`
                : null,
              outcome.liveSshCertificates > 0
                ? `${outcome.liveSshCertificates} SSH certificate${outcome.liveSshCertificates === 1 ? ' has' : 's have'} not expired`
                : null,
            ].filter((part): part is string => part !== null);
            throw new ProblemError(
              409,
              'application-in-use',
              'Application still in use',
              `Not deleted: ${parts.join(', and ')}. Remove it from those products and end the grants, or retire it.`,
              {
                products: outcome.products,
                liveGrants: outcome.liveGrants,
                liveSshCertificates: outcome.liveSshCertificates,
              },
            );
          }
        }
      }

      return deleteApplicationResponse.parse({
        deleted: { id, name: outcome.summary.name, assignments: outcome.summary.assignments },
      });
    },
  );

  /**
   * Sets or clears an application's logo.
   *
   * Its own route rather than a field on `PUT /applications/:id`: an upload
   * is a different kind of write (bytes, checked and hashed, not a string
   * copied into a column), and its refusals are about the FILE � which is a
   * different conversation from a slug that is taken. The same permission as
   * editing the application, because it is editing the application.
   *
   * A refusal answers 400 with `errors[{ path: 'icon' }]`, the shape a
   * schema failure has, so the console puts the reason beside the picker
   * with the code it already has for every other field.
   */
  app.put(
    '/applications/:id/icon',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = applicationIconRequest.parse(request.body);

      return request.db(async (tx) => {
        let result;
        try {
          result = await setApplicationIcon(tx, id, body.icon);
        } catch (cause) {
          if (cause instanceof ApplicationIconRefusedError) {
            throw new ProblemError(400, 'icon-refused', 'Logo refused', cause.message, {
              errors: [{ path: 'icon', message: cause.message }],
            });
          }
          throw cause;
        }
        if (!result) throw new ProblemError(404, 'not-found', 'Application not found');

        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'application.icon_update',
          targetType: 'Application',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          // What changed, never the picture: the audit trail is read far more
          // often than a logo changes, and 64 KB of base64 in every export is
          // a cost nobody asked for. The hash identifies the exact file if an
          // investigation ever needs to match one.
          payload: {
            slug: result.slug,
            icon:
              result.icon === null
                ? 'none'
                : result.icon.kind === 'builtin'
                  ? { kind: 'builtin', key: result.icon.key }
                  : {
                      kind: 'image',
                      contentType: result.icon.contentType,
                      bytes: result.icon.bytes,
                      sha256: result.hash,
                    },
          },
        });
        return { icon: result.icon };
      });
    },
  );

  /**
   * Each row with the name of who it covers. The console used to look names
   * up in the first 200 accounts and groups, so an assignment to anybody past
   * them read "Unknown user".
   */
  const withNames = async (
    tx: TenantClient,
    rows: Awaited<ReturnType<typeof listAssignments>>,
  ) => {
    const ids = (pick: (row: (typeof rows)[number]) => string | null) =>
      rows.map(pick).filter((value): value is string => value !== null);
    const users = await tx.user.findMany({
      where: { id: { in: ids((row) => row.userId) } },
      select: { id: true, displayName: true, login: true },
    });
    const groups = await tx.group.findMany({
      where: { id: { in: ids((row) => row.groupId) } },
      select: { id: true, name: true },
    });
    const units = await tx.orgUnit.findMany({
      where: { id: { in: ids((row) => row.orgUnitId) } },
      select: { id: true, name: true },
    });
    const names = new Map<string, string>([
      ...users.map((user) => [user.id, user.displayName || user.login] as const),
      ...groups.map((group) => [group.id, group.name] as const),
      ...units.map((unit) => [unit.id, unit.name] as const),
    ]);
    return rows.map((row) => ({
      ...row,
      name: names.get(row.userId ?? row.groupId ?? row.orgUnitId ?? '') ?? null,
    }));
  };

  app.get(
    '/applications/:id/assignments',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const assignments = await request.db(async (tx) => withNames(tx, await listAssignments(tx, id)));
      return { assignments };
    },
  );

  /**
   * One assignment, read on its own: what a client that made one reads back,
   * and a 404 once it is removed. Scoped by the application in the path.
   */
  app.get(
    '/applications/:id/assignments/:assignmentId',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_READ) },
    async (request) => {
      const { id, assignmentId } = assignmentParams.parse(request.params);
      const [assignment] = await request.db(async (tx) => {
        const row = await findAssignment(tx, id, assignmentId);
        return row ? withNames(tx, [row]) : [];
      });
      if (!assignment) throw new ProblemError(404, 'not-found', 'Assignment not found');
      return assignment;
    },
  );

  app.post(
    '/applications/:id/assignments',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const subject = assignApplicationRequest.parse(request.body);

      const assignment = await request.db(async (tx) => {
        const application = await findApplication(tx, id);
        if (!application) throw new ProblemError(404, 'not-found', 'Application not found');

        const row = await assignApplication(tx, id, subject);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'application.assign',
          targetType: 'Application',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { subjectType: subject.type, subjectId: subject.id },
        });
        return row;
      });

      // `ok` as before, and the assignment, so a client has its id without
      // listing. The existing row when the subject was already assigned.
      return reply.status(201).send({ ok: true, ...assignment });
    },
  );

  app.delete(
    '/applications/:id/assignments/:assignmentId',
    { preHandler: requirePermission(PERMISSIONS.ACCESS_MANAGE) },
    async (request, reply) => {
      const { id, assignmentId } = assignmentParams.parse(request.params);

      await request.db(async (tx) => {
        // Nothing removed -- no such assignment, or one of a different
        // application than :id -- is still 204 (the call is idempotent), but
        // it is not an event: there is nothing to attribute to :id.
        if ((await unassignApplication(tx, id, assignmentId)) === 0) return;
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'application.unassign',
          targetType: 'Application',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { assignmentId },
        });
      });

      return reply.status(204).send();
    },
  );
}
