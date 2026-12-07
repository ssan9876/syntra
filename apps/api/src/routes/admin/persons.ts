import type { FastifyInstance } from 'fastify';
import { statusPageQuery } from './list-query.js';
import {
  contractParams,
  createContractRequest,
  createPersonRequest,
  deactivatePersonRequest,
  idParam,
  importRequest,
  linkUserRequest,
  patchContractRequest,
  patchPersonRequest,
} from '@syntra/contracts';
import {
  PERMISSIONS,
  assertReferenceInTenant,
  createContract,
  createPerson,
  deactivatePerson,
  explainPersonAccess,
  importPersons,
  assertVerifiedEmailAddress,
  assertPersonEmailFree,
  followPersonEmail,
  domainIsCovered,
  emailDomainOf,
  verifiedEmailDomains,
  linkUserToPerson,
  unlinkUser,
  listContracts,
  listPersons,
  parsePersonCsv,
  reactivatePerson,
  recordEvent,
  updateContract,
  usersForPerson,
  hasPermission,
  projectPersonFields,
  assertRectificationCase,
  recordRectification,
  PrivacyCaseRefusedError,
  caseInsensitiveEquals,
} from '@syntra/core';
import type { TenantClient } from '@syntra/db';
import { ProblemError } from '../../plugins/problem-json.js';
import { requireSession } from '../../plugins/require-session.js';
import { requirePermission } from '../../plugins/require-permission.js';

/**
 * Rectification under a data-subject request (backlog #70) is the ordinary
 * edit with the case named. Citing a case needs `privacy.manage` -- the case
 * register is that permission's -- and the case must be open and about this
 * person. Returns nothing; throws the problem to answer with.
 */
async function assertCitedCase(
  tx: TenantClient,
  userId: string,
  caseId: string | undefined,
  personId: string,
): Promise<void> {
  if (caseId === undefined) return;
  if (!(await hasPermission(tx, userId, PERMISSIONS.PRIVACY_MANAGE))) {
    throw new ProblemError(403, 'forbidden', 'Forbidden', `Citing a privacy case requires ${PERMISSIONS.PRIVACY_MANAGE}`);
  }
  try {
    await assertRectificationCase(tx, caseId, personId);
  } catch (cause) {
    if (cause instanceof PrivacyCaseRefusedError) {
      throw new ProblemError(cause.code === 'not-found' ? 404 : 409, `privacy-${cause.code}`, 'Privacy case refused', cause.message);
    }
    throw cause;
  }
}

export async function registerAdminPersonRoutes(
  app: FastifyInstance,
): Promise<void> {
  app.addHook('preHandler', requireSession('admin'));

  /**
   * Deactivates the PERSON and nothing else.
   *
   * Their logins are left alone on purpose. A person and an account are
   * different things — the distinction this product is built on — and
   * cascading would make one button do two jobs while naming only one of them.
   * The accounts are deactivated per account, by whoever owns them.
   *
   * `Person` has no `statusReason` column, so the reason lives on the audit
   * event. That is where "why, and who decided" is looked for anyway.
   */
  app.post(
    '/persons/:id/deactivate',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const { reason } = deactivatePersonRequest.parse(request.body);
      return request.db(async (tx) => {
        const existing = await tx.person.findUnique({ where: { id } });
        if (!existing) throw new ProblemError(404, 'not-found', 'Person not found');
        const updated = await deactivatePerson(tx, id);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.deactivate',
          targetType: 'Person',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: {
            name: `${existing.givenName} ${existing.familyName}`,
            reason,
          },
        });
        return updated;
      });
    },
  );

  app.post(
    '/persons/:id/reactivate',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      return request.db(async (tx) => {
        const existing = await tx.person.findUnique({ where: { id } });
        if (!existing) throw new ProblemError(404, 'not-found', 'Person not found');
        const updated = await reactivatePerson(tx, id);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.reactivate',
          targetType: 'Person',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { name: `${existing.givenName} ${existing.familyName}` },
        });
        return updated;
      });
    },
  );

  app.get(
    '/persons',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_READ) },
    async (request) => {
      const { q, status, page, pageSize } = statusPageQuery.parse(request.query);
      const result = await request.db((tx) =>
        Promise.all([
          listPersons(tx, { search: q, status, page, pageSize }),
          hasPermission(tx, request.session.userId, PERMISSIONS.IDENTITY_SENSITIVE_READ),
        ]),
      );
      const [pageResult, canReadSensitive] = result;
      return {
        persons: pageResult.rows.map((person) => projectPersonFields(person, canReadSensitive)),
        total: pageResult.total,
        page: pageResult.page,
        pageSize: pageResult.pageSize,
      };
    },
  );

  app.get(
    '/persons/:id',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);

      return request.db(async (tx) => {
        const person = await tx.person.findUnique({ where: { id } });
        if (!person) {
          throw new ProblemError(404, 'not-found', 'Person not found');
        }
        const canReadSensitive = await hasPermission(
          tx,
          request.session.userId,
          PERMISSIONS.IDENTITY_SENSITIVE_READ,
        );
        return projectPersonFields({
          ...person,
          contracts: await listContracts(tx, id),
          users: await usersForPerson(tx, id),
        }, canReadSensitive);
      });
    },
  );

  /**
   * Why this person holds what they hold, in every target system.
   *
   * `PROVISION_READ` and not `IDENTITY_READ`: somebody who may read the person
   * register is not thereby entitled to see every entitlement that person
   * holds in every target system. It lives here, beside `/persons/:id`,
   * because the person routes are already a plugin under `/api/admin` and
   * there is no `/api/persons` in this application.
   */
  app.get(
    '/persons/:id/access',
    { preHandler: requirePermission(PERMISSIONS.PROVISION_READ) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const person = await request.db((tx) =>
        tx.person.findUnique({ where: { id }, select: { id: true } }),
      );
      // Otherwise a person who does not exist answers 200 with an empty list,
      // which reads as "this person holds nothing" rather than "no such
      // person" — and those are opposite answers to an auditor.
      if (!person) throw new ProblemError(404, 'not-found', 'Person not found');
      return explainPersonAccess(request.tenantId, id);
    },
  );

  app.post(
    '/persons',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request, reply) => {
      const body = createPersonRequest.parse(request.body);

      const person = await request.db(async (tx) => {
        // A refusal, not a warning: `allowDuplicate` does not reach it. The
        // business email is unique per tenant across every status.
        await assertPersonEmailFree(tx, body.businessEmail);

        if (!body.allowDuplicate) {
          // Active people only. A leaver's record is not a reason to refuse
          // their replacement, and a namesake who left last year is exactly
          // the kind of false alarm that teaches people to click through a
          // warning without reading it. The email is not asked here: the
          // check above already refused a shared one.
          const candidates = await tx.person.findMany({
            where: {
              status: 'active',
              givenName: caseInsensitiveEquals(body.givenName.trim()),
              familyName: caseInsensitiveEquals(body.familyName.trim()),
            },
            select: {
              id: true,
              givenName: true,
              familyName: true,
              businessEmail: true,
            },
            // Bounded because the form LISTS them. An unbounded list on a
            // common name is a page of links nobody reads, which is the same
            // as no warning at all.
            take: 5,
          });
          if (candidates.length > 0) {
            throw new ProblemError(
              409,
              'possible-duplicate',
              'Possible duplicate',
              'Check the matches before creating a new record. Records cannot be merged later.',
              { candidates },
            );
          }
        }

        if (body.externalId) {
          const clash = await tx.person.findFirst({
            where: { externalId: body.externalId },
          });
          if (clash) {
            throw new ProblemError(
              409,
              'conflict',
              'Conflict',
              `external id already exists: ${body.externalId}`,
            );
          }
        }

        await assertVerifiedEmailAddress(tx, body.businessEmail, 'businessEmail');
        const created = await createPerson(tx, body);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.create',
          targetType: 'Person',
          targetId: created.id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { externalId: created.externalId },
        });
        return created;
      });

      return reply.status(201).send(person);
    },
  );

  app.post(
    '/persons/:id/contracts',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const body = createContractRequest.parse(request.body);

      const contract = await request.db(async (tx) => {
        const person = await tx.person.findUnique({ where: { id } });
        if (!person) {
          throw new ProblemError(404, 'not-found', 'Person not found');
        }

        const clash = await tx.contract.findFirst({
          where: { personId: id, sequence: body.sequence },
        });
        if (clash) {
          throw new ProblemError(
            409,
            'conflict',
            'Conflict',
            `contract sequence ${body.sequence} already exists for this person`,
          );
        }

        // Surfaced as a conflict rather than a 500: the partial unique index
        // is the authority on "one primary per person", and violating it is a
        // caller mistake, not a server fault.
        if (body.isPrimary) {
          const primary = await tx.contract.findFirst({
            where: { personId: id, isPrimary: true },
          });
          if (primary) {
            throw new ProblemError(
              409,
              'conflict',
              'Conflict',
              'this person already has a primary contract',
            );
          }
        }

        const created = await createContract(tx, id, body);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'contract.create',
          targetType: 'Contract',
          targetId: created.id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { personId: id, sequence: created.sequence },
        });
        return created;
      });

      return reply.status(201).send(contract);
    },
  );

  app.post(
    '/persons/:id/link-user',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const { userId } = linkUserRequest.parse(request.body);

      await request.db(async (tx) => {
        const person = await tx.person.findUnique({ where: { id } });
        const user = await tx.user.findUnique({ where: { id: userId } });
        if (!person || !user) {
          throw new ProblemError(404, 'not-found', 'Person or user not found');
        }
        // A service account belongs to no person; linking one would put a
        // person's account under the service-account password rules.
        if (user.kind === 'service') {
          throw new ProblemError(
            409,
            'service-account-person',
            'Service accounts cannot be linked',
            `${user.login} is a service account. Change it to a person account first.`,
          );
        }

        await linkUserToPerson(tx, userId, id);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.linkUser',
          targetType: 'Person',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { login: user.login },
        });
      });

      return reply.status(204).send();
    },
  );

  /**
   * The reverse of link-user: the account stops belonging to this person.
   *
   * For an account that was linked to a person it is not really somebody's —
   * an integration's login that ended up with a person record of its own. It
   * has to be unlinked before it can become a service account, since a
   * service account belongs to no person. The account itself is untouched:
   * it keeps its password, tokens and status. What changes is that the
   * person's leaver no longer disables it, and it no longer inherits the
   * person's org unit for application access, so both are said in the audit
   * payload by naming the person it left.
   */
  app.post(
    '/persons/:id/unlink-user',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request, reply) => {
      const { id } = idParam.parse(request.params);
      const { userId } = linkUserRequest.parse(request.body);

      await request.db(async (tx) => {
        const person = await tx.person.findUnique({ where: { id } });
        const user = await tx.user.findUnique({ where: { id: userId } });
        if (!person || !user) {
          throw new ProblemError(404, 'not-found', 'Person or user not found');
        }
        // Named rather than silently succeeding: unlinking from the wrong
        // person is a stale page, and a 204 would hide it.
        if (user.personId !== id) {
          throw new ProblemError(
            409,
            'not-linked',
            'That account is not linked to this person',
            `${user.login} is not linked to ${person.givenName} ${person.familyName}.`,
          );
        }

        await unlinkUser(tx, userId);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.unlinkUser',
          targetType: 'Person',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { login: user.login, userId },
        });
      });

      return reply.status(204).send();
    },
  );

  app.post(
    '/persons/import',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request, reply) => {
      const { csv } = importRequest.parse(request.body);
      const { rows, errors } = parsePersonCsv(csv);

      // Nothing usable: refuse outright rather than reporting a hollow success.
      if (rows.length === 0) {
        return reply.status(400).type('application/problem+json').send({
          type: 'https://syntra.dev/problems/csv-invalid',
          title: 'CSV could not be imported',
          status: 400,
          errors,
        });
      }

      /*
       * A row naming somebody a person source owns is refused rather than
       * applied.
       *
       * The reasoning on the PATCH below used to cover this: the import was
       * the authority because it only ran when somebody uploaded a file. A
       * scheduled import breaks that -- letting an upload overwrite fields a
       * nightly feed reverts at 02:00 is worse than refusing, and the refusal
       * names the source so the operator knows where the change belongs.
       */
      const claimed = await request.db((tx) =>
        tx.person.findMany({
          where: {
            externalId: { in: rows.map((r) => r.externalId) },
            sourceId: { not: null },
          },
          select: { externalId: true, source: { select: { name: true } } },
        }),
      );
      const claimedBy = new Map(
        claimed.flatMap((p) =>
          p.externalId === null
            ? []
            : ([[p.externalId, p.source?.name ?? 'a person source']] as const),
        ),
      );

      // A business email outside every verified domain is refused per row,
      // like a claimed row: the rest of the file still imports.
      const verified = await request.db((tx) => verifiedEmailDomains(tx));
      const unverifiedDomain = (row: (typeof rows)[number]) => {
        if (!row.businessEmail) return null;
        const domain = emailDomainOf(row.businessEmail) ?? row.businessEmail.slice(row.businessEmail.lastIndexOf('@') + 1);
        return domainIsCovered(domain, verified) ? null : domain;
      };
      const importable = rows.filter((row) => !claimedBy.has(row.externalId) && unverifiedDomain(row) === null);
      for (const [index, row] of rows.entries()) {
        const domain = claimedBy.has(row.externalId) ? null : unverifiedDomain(row);
        if (domain !== null) {
          errors.push({
            line: index + 2,
            message: `${row.externalId}: ${domain} is not a verified email domain for this organisation`,
          });
        }
      }
      for (const [index, row] of rows.entries()) {
        const owner = claimedBy.get(row.externalId);
        if (owner === undefined) continue;
        // More entries in the same array the parser fills, so the existing
        // "partial success is reported, never hidden" contract carries this
        // unchanged.
        errors.push({
          line: index + 2,
          message:
            `${row.externalId} is owned by the person source "${owner}"; ` +
            `change it there, or the next run will revert it`,
        });
      }

      const result = await request.db(async (tx) => {
        const imported = await importPersons(tx, importable);
        errors.push(...imported.errors);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.import',
          targetType: 'Person',
          targetId: null,
          outcome: 'success',
          sourceIp: request.ip,
          payload: { created: imported.created, updated: imported.updated, rejected: errors.length },
        });
        return { created: imported.created, updated: imported.updated };
      });

      // Partial success is reported, never hidden: the caller sees both what
      // landed and every line that did not.
      return { ...result, errors };
    },
  );

  /**
   * Correcting a person's record.
   *
   * A source-owned person is source-owned in the same sense a synced user is:
   * the fields the source MAPS are the source's, and an edit to one is
   * reverted by the next run.
   *
   * This used to be safe to allow unconditionally, and the reasoning held
   * while it was true: people arrived by CSV import, which only ran when
   * somebody uploaded a file, so an overwrite happened while they watched. A
   * scheduled import breaks that clause -- a nightly run reverting an edit at
   * 02:00 tells nobody.
   *
   * Only the mapped fields are refused. Everything else stays editable,
   * including the departure override, which is precisely the field that exists
   * for a human who knows something the feed does not.
   */
  app.patch(
    '/persons/:id',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request) => {
      const { id } = idParam.parse(request.params);
      const body = patchPersonRequest.parse(request.body);

      return request.db(async (tx) => {
        const existing = await tx.person.findUnique({ where: { id } });
        if (!existing) throw new ProblemError(404, 'not-found', 'Person not found');
        await assertCitedCase(tx, request.session.userId, body.privacyCaseId, id);

        if (existing.sourceId !== null) {
          const owned = await tx.personFieldMapping.findMany({
            where: { sourceId: existing.sourceId, recordType: 'person' },
            select: { targetField: true },
          });
          const ownedFields = new Set(owned.map((m) => m.targetField));
          const clashing = Object.keys(body).filter((field) => ownedFields.has(field));
          if (clashing.length > 0) {
            const source = await tx.personSource.findUnique({
              where: { id: existing.sourceId },
              select: { name: true },
            });
            throw new ProblemError(
              409,
              'source-owned',
              'Fields set by a person source',
              `${clashing.join(', ')} ${clashing.length === 1 ? 'is' : 'are'} ` +
                `set by the person source "${source?.name ?? existing.sourceId}". ` +
                `Change ${clashing.length === 1 ? 'it' : 'them'} in the source.`,
              {
                errors: clashing.map((path) => ({
                  path,
                  message: 'maintained by a source',
                })),
              },
            );
          }
        }

        if (
          body.externalId !== undefined &&
          body.externalId !== null &&
          body.externalId !== existing.externalId
        ) {
          // Unique per tenant, and the key a CSV import matches on: two people
          // sharing one would make the next import update whichever it found
          // first.
          const clash = await tx.person.findFirst({
            where: { externalId: body.externalId },
          });
          if (clash) {
            throw new ProblemError(409, 'conflict', 'Conflict', undefined, {
              errors: [
                {
                  path: 'externalId',
                  message: `another person already has the id ${body.externalId}`,
                },
              ],
            });
          }
        }

        // Looked up in this tenant first: the foreign key alone accepts another
        // tenant's org unit. See tenant-reference.ts in core.
        await assertReferenceInTenant(tx, 'orgUnit', body.orgUnitId, 'orgUnitId');
        await assertVerifiedEmailAddress(tx, body.businessEmail, 'businessEmail');
        if (body.businessEmail) {
          await assertPersonEmailFree(tx, body.businessEmail, { exceptPersonId: id });
        }
        const updated = await tx.person.update({
          where: { id },
          data: {
            ...(body.givenName === undefined ? {} : { givenName: body.givenName }),
            ...(body.familyName === undefined ? {} : { familyName: body.familyName }),
            ...(body.businessEmail === undefined ? {} : { businessEmail: body.businessEmail }),
            ...(body.personalEmail === undefined ? {} : { personalEmail: body.personalEmail }),
            ...(body.externalId === undefined ? {} : { externalId: body.externalId }),
            // `null` clears the assignment and sends this person back to the
            // template; omitted leaves it alone. The two are different
            // requests and Zod keeps them apart.
            ...(body.orgUnitId === undefined ? {} : { orgUnitId: body.orgUnitId }),
          },
        });
        // The person's logins carry their business email. Refused, with the
        // person update rolled back, when another login already has it.
        const accountsFollowed = await followPersonEmail(tx, id);
        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.update',
          targetType: 'Person',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: {
            from: { givenName: existing.givenName, familyName: existing.familyName },
            to: { givenName: updated.givenName, familyName: updated.familyName },
            ...(accountsFollowed === 0 ? {} : { accountsFollowed }),
            ...(body.privacyCaseId === undefined ? {} : { privacyCaseId: body.privacyCaseId }),
          },
        });
        if (body.privacyCaseId !== undefined) {
          await recordRectification(tx, body.privacyCaseId, {
            actorUserId: request.session.userId,
            record: 'person',
            recordId: id,
            fields: Object.keys(body).filter((key) => key !== 'privacyCaseId'),
            sourceIp: request.ip,
          });
        }
        return updated;
      });
    },
  );

  /**
   * Correcting a contract, addressed by the sequence its person holds it at.
   *
   * By sequence rather than by contract id because that is how the console
   * reads them: `GET /persons/:id` returns contracts nested under the person,
   * and a row on that screen knows its sequence and never sees a uuid.
   *
   * Promoting to primary DEMOTES the incumbent here, where the create path
   * refuses instead. The two are not inconsistent: adding a contract and
   * declaring it primary while another already is is a caller who has not
   * looked, whereas promoting an existing contract can only mean demoting the
   * one it replaces — refusing would make promotion take two calls and leave
   * the person with no primary contract in between.
   */
  app.patch(
    '/persons/:id/contracts/:sequence',
    { preHandler: requirePermission(PERMISSIONS.IDENTITY_WRITE) },
    async (request) => {
      const { id, sequence } = contractParams.parse(request.params);
      const body = patchContractRequest.parse(request.body);

      return request.db(async (tx) => {
        const person = await tx.person.findUnique({ where: { id } });
        if (!person) throw new ProblemError(404, 'not-found', 'Person not found');
        await assertCitedCase(tx, request.session.userId, body.privacyCaseId, id);

        const before = await tx.contract.findFirst({
          where: { personId: id, sequence },
        });
        if (!before) throw new ProblemError(404, 'not-found', 'Contract not found');

        const startDate = body.startDate ?? before.startDate;
        const endDate = body.endDate === undefined ? before.endDate : body.endDate;
        if (endDate !== null && endDate < startDate) {
          throw new ProblemError(
            400,
            'invalid-contract-dates',
            'Invalid contract dates',
            'The end date must be on or after the start date.',
            { errors: [{ path: 'endDate', message: 'must be on or after startDate' }] },
          );
        }
        const updated = await updateContract(tx, id, sequence, body);
        if (!updated) throw new ProblemError(404, 'not-found', 'Contract not found');

        await recordEvent(tx, {
          actorUserId: request.session.userId,
          action: 'person.updateContract',
          targetType: 'Person',
          targetId: id,
          outcome: 'success',
          sourceIp: request.ip,
          payload: {
            sequence,
            from: {
              jobTitle: before?.jobTitle ?? null,
              department: before?.department ?? null,
              isPrimary: before?.isPrimary ?? null,
            },
            to: {
              jobTitle: updated.jobTitle,
              department: updated.department,
              isPrimary: updated.isPrimary,
            },
            ...(body.privacyCaseId === undefined ? {} : { privacyCaseId: body.privacyCaseId }),
          },
        });
        if (body.privacyCaseId !== undefined) {
          await recordRectification(tx, body.privacyCaseId, {
            actorUserId: request.session.userId,
            record: 'contract',
            recordId: updated.id,
            fields: Object.keys(body).filter((key) => key !== 'privacyCaseId'),
            sourceIp: request.ip,
          });
        }
        return updated;
      });
    },
  );
}
