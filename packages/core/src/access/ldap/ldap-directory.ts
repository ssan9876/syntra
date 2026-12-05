import type { TenantClient } from '@syntra/db';
import { effectiveOrgUnitsForUsers } from '../effective-org-unit.js';
import type { LdapAttributeMapping } from './ldap-config-service.js';

/** A person as an LDAP application sees them. Field names match `LDAP_SOURCE_FIELDS`. */
export interface LdapPerson {
  userId: string;
  login: string;
  email: string;
  displayName: string;
  givenName: string;
  familyName: string;
  externalId: string | null;
  groupIds: string[];
}

export interface LdapGroup {
  id: string;
  name: string;
  memberUserIds: string[];
}

export interface LdapDirectorySnapshot {
  applicationId: string;
  baseDn: string;
  attributeMapping: LdapAttributeMapping;
  people: LdapPerson[];
  groups: LdapGroup[];
}

const MAX_ORG_UNIT_DEPTH = 64;

/**
 * The active person logins an application resolves for, computed for the
 * whole tenant at once.
 *
 * The same three paths as `resolveApplicationIdsForUser`, and the same rules:
 * a direct assignment; an assignment to an ACTIVE group the login belongs to;
 * an assignment to an ACTIVE org unit at or above the login's effective unit,
 * where an inactive unit grants nothing but is still walked through. That
 * function answers for one login; this answers for every login in a fixed
 * number of queries, which is what a directory search needs.
 */
export async function assignedUserIdsForApplication(tx: TenantClient, applicationId: string): Promise<Set<string>> {
  const app = await tx.application.findUnique({ where: { id: applicationId }, select: { status: true } });
  if (!app || app.status !== 'active') return new Set();

  const assignments = await tx.appAssignment.findMany({
    where: { applicationId },
    select: { userId: true, groupId: true, orgUnitId: true },
  });
  const userIds = new Set(assignments.flatMap((a) => (a.userId ? [a.userId] : [])));
  const groupIds = assignments.flatMap((a) => (a.groupId ? [a.groupId] : []));
  const unitIds = new Set(assignments.flatMap((a) => (a.orgUnitId ? [a.orgUnitId] : [])));

  if (groupIds.length > 0) {
    const members = await tx.groupMembership.findMany({
      where: { groupId: { in: groupIds }, group: { status: 'active' } },
      select: { userId: true },
    });
    for (const m of members) userIds.add(m.userId);
  }

  if (unitIds.size > 0) {
    const units = await tx.orgUnit.findMany({ select: { id: true, parentId: true, status: true } });
    const byId = new Map(units.map((u) => [u.id, u]));
    // Does the chain from `unitId` upwards reach an assigned, active unit?
    const memo = new Map<string, boolean>();
    const grants = (start: string): boolean => {
      if (memo.has(start)) return memo.get(start)!;
      const seen = new Set<string>();
      let current: string | null = start;
      let result = false;
      for (let depth = 0; current && depth < MAX_ORG_UNIT_DEPTH; depth += 1) {
        if (seen.has(current)) break;
        seen.add(current);
        const unit = byId.get(current);
        if (unit?.status === 'active' && unitIds.has(current)) {
          result = true;
          break;
        }
        current = unit?.parentId ?? null;
      }
      memo.set(start, result);
      return result;
    };
    const users = await tx.user.findMany({
      where: { status: 'active' },
      select: { id: true, orgUnitId: true, personId: true },
    });
    const effective = await effectiveOrgUnitsForUsers(tx, users);
    for (const [userId, unit] of effective) {
      if (grants(unit.orgUnitId)) userIds.add(userId);
    }
  }
  return userIds;
}

/** Splits a display name when no person record gives the parts. */
function splitName(displayName: string, login: string): { givenName: string; familyName: string } {
  const parts = displayName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { givenName: login, familyName: login };
  if (parts.length === 1) return { givenName: parts[0]!, familyName: parts[0]! };
  return { givenName: parts.slice(0, -1).join(' '), familyName: parts[parts.length - 1]! };
}

/**
 * Everything an LDAP application can see: the active person logins assigned
 * to it, and the active groups at least one of them is in, with members
 * limited to those logins. Service accounts are never listed.
 */
export async function loadLdapDirectory(tx: TenantClient, applicationId: string): Promise<LdapDirectorySnapshot | null> {
  const config = await tx.ldapConfig.findUnique({ where: { applicationId } });
  if (!config) return null;

  const assigned = await assignedUserIdsForApplication(tx, applicationId);
  const users =
    assigned.size === 0
      ? []
      : await tx.user.findMany({
          where: { id: { in: [...assigned] }, status: 'active', kind: 'person' },
          select: { id: true, login: true, email: true, displayName: true, personId: true },
          orderBy: { login: 'asc' },
        });
  const personIds = users.flatMap((u) => (u.personId ? [u.personId] : []));
  const persons =
    personIds.length === 0
      ? []
      : await tx.person.findMany({
          where: { id: { in: personIds } },
          select: { id: true, givenName: true, familyName: true, externalId: true },
        });
  const personById = new Map(persons.map((p) => [p.id, p]));

  const visible = new Set(users.map((u) => u.id));
  const memberships =
    visible.size === 0
      ? []
      : await tx.groupMembership.findMany({
          where: { userId: { in: [...visible] }, group: { status: 'active' } },
          select: { userId: true, group: { select: { id: true, name: true } } },
        });
  const groups = new Map<string, LdapGroup>();
  const groupsOf = new Map<string, string[]>();
  for (const m of memberships) {
    const group = groups.get(m.group.id) ?? { id: m.group.id, name: m.group.name, memberUserIds: [] };
    group.memberUserIds.push(m.userId);
    groups.set(m.group.id, group);
    groupsOf.set(m.userId, [...(groupsOf.get(m.userId) ?? []), m.group.id]);
  }

  const people: LdapPerson[] = users.map((u) => {
    const person = u.personId ? personById.get(u.personId) : undefined;
    const names = person ? { givenName: person.givenName, familyName: person.familyName } : splitName(u.displayName, u.login);
    return {
      userId: u.id,
      login: u.login,
      email: u.email,
      displayName: u.displayName,
      givenName: names.givenName,
      familyName: names.familyName,
      externalId: person?.externalId ?? null,
      groupIds: groupsOf.get(u.id) ?? [],
    };
  });

  return {
    applicationId,
    baseDn: config.baseDn,
    attributeMapping: config.attributeMapping as LdapAttributeMapping,
    people,
    groups: [...groups.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}
