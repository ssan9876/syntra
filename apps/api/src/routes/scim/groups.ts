import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { TenantClient } from '@syntra/db';
import { Prisma } from '@syntra/db';
import {
  PERMISSIONS,
  ScimError,
  addMember,
  caseInsensitiveEquals,
  createGroup,
  deactivateGroup,
  interpretPatch,
  parsePagination,
  parseScimFilter,
  projectScimResource,
  recordEvent,
  removeMember,
  scimFilterWhere,
  scimGroupVersion,
  scimOrderBy,
  toScimGroup,
  toScimList,
} from '@syntra/core';
import { requirePermission } from '../../plugins/require-permission.js';
import { SCIM_MAX_RESULTS, scimBaseUrl } from './index.js';
import { assertIfMatch, assertResourceId, isResourceId, sendResource } from './conditional.js';

const groupSelect = {
  id: true,
  name: true,
  status: true,
  sourceAnchor: true,
} as const;

async function scimSourceId(tx: TenantClient): Promise<string> {
  const sources = await tx.directorySource.findMany({
    where: { type: 'scim', enabled: true },
    select: { id: true, name: true },
  });
  if (sources.length === 0) {
    throw new ScimError(409, null, 'No SCIM source is configured.');
  }
  if (sources.length > 1) {
    throw new ScimError(409, null, 'More than one SCIM source is configured.');
  }
  return sources[0]!.id;
}

async function readGroup(tx: TenantClient, id: string) {
  const group = await tx.group.findUnique({ where: { id }, select: groupSelect });
  if (!group) throw new ScimError(404, null, `No group with id ${id}`);
  return group;
}

/** The same ownership rule Users get, for the same reason. */
async function assertOwned(tx: TenantClient, id: string, sourceId: string) {
  const row = await tx.group.findUnique({ where: { id }, select: { sourceId: true } });
  if (!row) throw new ScimError(404, null, `No group with id ${id}`);
  if (row.sourceId !== sourceId) {
    throw new ScimError(
      409,
      'mutability',
      'This group is owned by another source and cannot be changed through SCIM.',
    );
  }
}

async function membersOf(tx: TenantClient, groupId: string) {
  const rows = await tx.groupMembership.findMany({
    where: { groupId },
    select: { user: { select: { id: true, displayName: true } } },
  });
  return rows.map((row) => ({ id: row.user.id, displayName: row.user.displayName }));
}

/**
 * Locks the group's row for the rest of the transaction and checks `If-Match`
 * against the version it has now, members included.
 *
 * Every SCIM write to a group takes this lock before it touches a membership,
 * so two conditional writes holding the same ETag cannot both pass. The
 * statement runs on the tenant's transaction, under row-level security, with
 * the id as a bound parameter.
 */
async function lockForWrite(request: FastifyRequest, tx: TenantClient, id: string) {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "Group" WHERE id = ${id}::uuid FOR UPDATE`);
  assertIfMatch(request, scimGroupVersion(await readGroup(tx, id), await membersOf(tx, id)));
}

/** A rename or a create onto a name in use is a 409, not the index's P2002. */
async function assertNameFree(tx: TenantClient, displayName: string, id: string | null) {
  // Case-insensitive to match the filter: a client that looked for "Payroll",
  // found nothing and POSTed it must not create a second group beside
  // "payroll".
  const clash = await tx.group.findFirst({
    where: { name: caseInsensitiveEquals(displayName) },
    select: { id: true },
  });
  if (clash && clash.id !== id) {
    throw new ScimError(409, 'uniqueness', `A group named '${displayName}' already exists.`);
  }
}

async function assertAnchorFree(
  tx: TenantClient,
  sourceId: string,
  externalId: string,
  id: string | null,
) {
  const anchored = await tx.group.findFirst({
    where: { sourceId, sourceAnchor: externalId, ...(id === null ? {} : { NOT: { id } }) },
    select: { id: true },
  });
  if (anchored) {
    throw new ScimError(
      409,
      'uniqueness',
      `A group with externalId '${externalId}' already exists.`,
    );
  }
}

/**
 * Makes the membership exactly `ids`: a `replace` of `members`, and a PUT.
 *
 * Through `addMember` and `removeMember` one at a time, the same functions
 * the single-member operations use, so whatever follows from a membership
 * changing follows here too. Returns how many were added and removed.
 */
async function setMembers(tx: TenantClient, groupId: string, ids: string[]) {
  const wanted = new Set(distinctIds(ids));
  await assertUsersExist(tx, [...wanted]);
  const current = new Set((await membersOf(tx, groupId)).map((member) => member.id));
  let added = 0;
  let removed = 0;
  for (const userId of current) {
    if (wanted.has(userId)) continue;
    await removeMember(tx, groupId, userId);
    removed++;
  }
  for (const userId of wanted) {
    if (current.has(userId)) continue;
    await addMember(tx, groupId, userId);
    added++;
  }
  return { added, removed };
}

/**
 * Each id once, lower-cased as the database returns a `uuid`. A client that
 * names a member twice, or in capitals, means the same member.
 */
function distinctIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => id.trim().toLowerCase()))];
}

function memberIdsOf(body: Record<string, unknown>): string[] {
  return Array.isArray(body.members)
    ? distinctIds(
        (body.members as Record<string, unknown>[])
          .map((member) => member?.value)
          .filter((value): value is string => typeof value === 'string'),
      )
    : [];
}

/**
 * Every id must be a user in this tenant.
 *
 * Checked before any of them is added, so a payload naming one bad id changes
 * nothing rather than half of what it asked for — a partially applied group
 * membership is a state neither side knows it is in. An id that is not a UUID
 * is nobody's, and is reported with the rest rather than sent to a `uuid`
 * column the database would refuse to compare it with.
 */
async function assertUsersExist(tx: TenantClient, ids: string[]) {
  const wanted = distinctIds(ids);
  if (wanted.length === 0) return;
  const wellFormed = wanted.filter(isResourceId);
  const found =
    wellFormed.length === 0
      ? []
      : await tx.user.findMany({ where: { id: { in: wellFormed } }, select: { id: true } });
  const known = new Set(found.map((row) => row.id));
  const missing = wanted.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new ScimError(400, 'invalidValue', `Not users in this tenant: ${missing.join(', ')}`);
  }
}

async function audit(
  request: FastifyRequest,
  tx: TenantClient,
  action: string,
  targetId: string,
  payload: Record<string, unknown>,
) {
  await recordEvent(tx, {
    actorUserId: request.session.userId,
    action,
    targetType: 'Group',
    targetId,
    outcome: 'success',
    sourceIp: request.ip,
    payload,
  });
}

export async function registerScimGroupRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/Groups',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_READ) },
    async (request, reply) => {
      const query = request.query as Record<string, string | undefined>;
      // `displayName` is caseExact false in SCIM's core schema, and the
      // correlate-then-POST flow depends on this lookup finding the group: an
      // IdP holding "Payroll" against a group stored as "payroll" would
      // otherwise be told it does not exist, POST it, and be refused 409 --
      // provisioning wedged with no move left from its side.
      //
      // A `where` object built from the parsed filter: values are bound
      // parameters, and the tenant client scopes the read by row-level
      // security, including the membership sub-query a `members` filter makes.
      const where = scimFilterWhere(
        parseScimFilter(query.filter),
        'Group',
      ) as Prisma.GroupWhereInput;
      const page = parsePagination(query.startIndex, query.count, SCIM_MAX_RESULTS);
      // A total order by default, and `scimOrderBy` ends every order with the
      // id. Without it, two groups sharing a name have no defined order
      // between pages, so a provisioning walk sees one twice and never sees
      // another -- and the symptom surfaces weeks later as an access-review
      // discrepancy, not as an error.
      const orderBy = scimOrderBy('Group', query.sortBy, query.sortOrder, [
        { name: 'asc' },
        { id: 'asc' },
      ]) as Prisma.GroupOrderByWithRelationInput[];

      const base = scimBaseUrl(request);
      // ONE transaction for the page, its total AND its memberships. Two
      // meant the members described a different instant than the count, and
      // the member read was one query per group -- two hundred round trips
      // for one list. `membersOf` stays for the single-resource route, where
      // there is one group and nothing to batch.
      const [total, rows, memberships] = await request.db(async (tx) => {
        const [total, rows] = await Promise.all([
          tx.group.count({ where }),
          tx.group.findMany({
            where,
            select: groupSelect,
            orderBy,
            skip: page.startIndex - 1,
            take: page.count,
          }),
        ]);
        const memberships = await tx.groupMembership.findMany({
          where: { groupId: { in: rows.map((row) => row.id) } },
          select: { groupId: true, user: { select: { id: true, displayName: true } } },
        });
        return [total, rows, memberships] as const;
      });

      const byGroup = new Map<string, { id: string; displayName: string }[]>();
      for (const row of memberships) {
        const list = byGroup.get(row.groupId) ?? [];
        list.push({ id: row.user.id, displayName: row.user.displayName });
        byGroup.set(row.groupId, list);
      }
      const resources = rows.map((row) =>
        projectScimResource(
          toScimGroup(row, byGroup.get(row.id) ?? [], base),
          query.attributes,
          query.excludedAttributes,
        ),
      );

      return reply
        .type('application/scim+json')
        .send(toScimList(resources, total, page.startIndex));
    },
  );

  app.get(
    '/Groups/:id',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_READ) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      assertResourceId(id, 'group');
      const base = scimBaseUrl(request);
      const resource = await request.db(async (tx) => {
        const group = await readGroup(tx, id);
        return toScimGroup(group, await membersOf(tx, id), base);
      });
      return sendResource(request, reply, resource);
    },
  );

  app.post(
    '/Groups',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const displayName =
        typeof body.displayName === 'string' && body.displayName.trim() !== ''
          ? body.displayName.trim()
          : null;
      if (displayName === null) {
        throw new ScimError(400, 'invalidValue', 'displayName is required');
      }
      const externalId =
        typeof body.externalId === 'string' && body.externalId.trim() !== ''
          ? body.externalId
          : null;
      const memberIds = memberIdsOf(body);

      const base = scimBaseUrl(request);
      const resource = await request.db(async (tx) => {
        const sourceId = await scimSourceId(tx);

        await assertNameFree(tx, displayName, null);
        if (externalId !== null) await assertAnchorFree(tx, sourceId, externalId, null);

        await assertUsersExist(tx, memberIds);

        const group = await createGroup(tx, displayName);
        await tx.group.update({
          where: { id: group.id },
          data: { sourceId, sourceAnchor: externalId },
        });
        for (const userId of memberIds) await addMember(tx, group.id, userId);

        await audit(request, tx, 'scim.group_created', group.id, {
          displayName,
          members: memberIds.length,
        });

        const row = await readGroup(tx, group.id);
        return toScimGroup(row, await membersOf(tx, group.id), base);
      });

      reply.header('location', `${base}/Groups/${(resource as { id: string }).id}`);
      return sendResource(request, reply, resource, 201);
    },
  );

  /**
   * A full replace: the name, the anchor and the membership become what the
   * payload says. A payload with no `members` leaves the group with none,
   * which is what replace means.
   */
  app.put(
    '/Groups/:id',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      assertResourceId(id, 'group');
      const body = (request.body ?? {}) as Record<string, unknown>;
      const displayName =
        typeof body.displayName === 'string' && body.displayName.trim() !== ''
          ? body.displayName.trim()
          : null;
      if (displayName === null) {
        throw new ScimError(400, 'invalidValue', 'displayName is required');
      }
      const externalId =
        typeof body.externalId === 'string' && body.externalId.trim() !== ''
          ? body.externalId
          : null;
      const memberIds = memberIdsOf(body);
      const base = scimBaseUrl(request);

      const resource = await request.db(async (tx) => {
        const sourceId = await scimSourceId(tx);
        await assertOwned(tx, id, sourceId);
        await lockForWrite(request, tx, id);

        await assertNameFree(tx, displayName, id);
        if (externalId !== null) await assertAnchorFree(tx, sourceId, externalId, id);

        await tx.group.update({
          where: { id },
          data: {
            name: displayName,
            // Only when the payload carries one, as for Users: a replace that
            // omits externalId must not null the anchor the IdP finds this
            // group by.
            ...(externalId === null ? {} : { sourceAnchor: externalId }),
          },
        });
        const changed = await setMembers(tx, id, memberIds);
        await audit(request, tx, 'scim.group_updated', id, { replaced: true });
        if (changed.added > 0) {
          await audit(request, tx, 'scim.member_added', id, { count: changed.added });
        }
        if (changed.removed > 0) {
          await audit(request, tx, 'scim.member_removed', id, { count: changed.removed });
        }

        const group = await readGroup(tx, id);
        return toScimGroup(group, await membersOf(tx, id), base);
      });

      return sendResource(request, reply, resource);
    },
  );

  app.patch(
    '/Groups/:id',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      assertResourceId(id, 'group');
      const operations = interpretPatch(request.body);
      const base = scimBaseUrl(request);

      const resource = await request.db(async (tx) => {
        const sourceId = await scimSourceId(tx);
        await assertOwned(tx, id, sourceId);
        await lockForWrite(request, tx, id);

        for (const operation of operations) {
          switch (operation.kind) {
            case 'ignored':
              // Accepted and not stored: see `interpretPatch`.
              break;
            case 'replaceMembers': {
              const changed = await setMembers(tx, id, operation.ids);
              if (changed.added > 0) {
                await audit(request, tx, 'scim.member_added', id, { count: changed.added });
              }
              if (changed.removed > 0) {
                await audit(request, tx, 'scim.member_removed', id, { count: changed.removed });
              }
              break;
            }
            case 'setExternalId':
              await assertAnchorFree(tx, sourceId, operation.value, id);
              await tx.group.update({ where: { id }, data: { sourceAnchor: operation.value } });
              await audit(request, tx, 'scim.group_updated', id, { externalId: true });
              break;
            case 'addMembers': {
              const ids = distinctIds(operation.ids);
              await assertUsersExist(tx, ids);
              for (const userId of ids) await addMember(tx, id, userId);
              await audit(request, tx, 'scim.member_added', id, { count: ids.length });
              break;
            }
            case 'removeMembers': {
              // An id that is not a UUID is nobody's, so it is no member to
              // remove either.
              let removed = 0;
              for (const userId of distinctIds(operation.ids).filter(isResourceId)) {
                removed += await removeMember(tx, id, userId);
              }
              await audit(request, tx, 'scim.member_removed', id, { count: removed });
              break;
            }
            case 'clearMembers': {
              const current = await membersOf(tx, id);
              for (const member of current) await removeMember(tx, id, member.id);
              await audit(request, tx, 'scim.member_removed', id, { count: current.length });
              break;
            }
            case 'setDisplayName': {
              // The same pre-check the POST does. Without it the unique index
              // raises P2002, which is not a ScimError, so the IdP renaming a
              // group onto a name in use -- routine when two are swapped, or a
              // rename is retried -- is told the server broke.
              await assertNameFree(tx, operation.value, id);
              await tx.group.update({ where: { id }, data: { name: operation.value } });
              await audit(request, tx, 'scim.group_updated', id, { displayName: true });
              break;
            }
            default:
              throw new ScimError(400, 'invalidPath', 'That operation is not valid on a Group');
          }
        }

        const group = await readGroup(tx, id);
        return toScimGroup(group, await membersOf(tx, id), base);
      });

      return sendResource(request, reply, resource);
    },
  );

  /**
   * Deactivates, exactly as the User route does.
   *
   * Deactivating a group revokes the access it granted and keeps the record of
   * who was in it, which is what makes reactivation put back exactly what was
   * there. A delete would take the membership history with it.
   */
  app.delete(
    '/Groups/:id',
    { preHandler: requirePermission(PERMISSIONS.DIRECTORY_WRITE) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      assertResourceId(id, 'group');

      await request.db(async (tx) => {
        const sourceId = await scimSourceId(tx);
        await assertOwned(tx, id, sourceId);
        await lockForWrite(request, tx, id);
        await deactivateGroup(tx, id, 'removed over SCIM');
        await audit(request, tx, 'scim.group_updated', id, { deactivated: true });
      });

      return reply.code(204).send();
    },
  );
}
