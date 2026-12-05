import type { LdapDirectorySnapshot, LdapPerson } from '@syntra/core';
import { escapeDnValue, parseDn, type DirectoryEntry } from '@syntra/protocols/ldap';

/**
 * The tree an LDAP application sees, built from a snapshot:
 *
 *   <base DN>
 *     ou=people   uid=<login>   inetOrgPerson
 *     ou=groups   cn=<name>     groupOfNames
 *
 * Pure, so its shape is tested without a database.
 */
export function buildDirectoryEntries(snapshot: LdapDirectorySnapshot): DirectoryEntry[] {
  const base = snapshot.baseDn;
  const peopleDn = `ou=people,${base}`;
  const groupsDn = `ou=groups,${base}`;
  const personDn = (p: LdapPerson) => `uid=${escapeDnValue(p.login)},${peopleDn}`;
  const groupDn = (name: string) => `cn=${escapeDnValue(name)},${groupsDn}`;

  const groupNames = new Map(snapshot.groups.map((g) => [g.id, g.name]));
  const byUserId = new Map(snapshot.people.map((p) => [p.userId, p]));

  const entries: DirectoryEntry[] = [baseEntry(base), ou(peopleDn, 'people'), ou(groupsDn, 'groups')];

  for (const person of snapshot.people) {
    const attributes: Record<string, string[]> = {
      objectClass: ['top', 'person', 'organizationalPerson', 'inetOrgPerson'],
      uid: [person.login],
    };
    for (const [attribute, source] of Object.entries(snapshot.attributeMapping)) {
      const value = person[source];
      if (typeof value === 'string' && value.trim() !== '') attributes[attribute] = [value];
    }
    // person requires cn and sn; an empty mapping must not produce an entry
    // a client's schema check rejects.
    attributes.cn ??= [person.displayName || person.login];
    attributes.sn ??= [person.familyName || person.login];
    const memberOf = person.groupIds.flatMap((id) => {
      const name = groupNames.get(id);
      return name === undefined ? [] : [groupDn(name)];
    });
    if (memberOf.length > 0) attributes.memberOf = memberOf;
    entries.push({ dn: personDn(person), attributes, operational: { entryUUID: [person.userId] } });
  }

  for (const group of snapshot.groups) {
    const members = group.memberUserIds.flatMap((id) => {
      const person = byUserId.get(id);
      return person ? [personDn(person)] : [];
    });
    if (members.length === 0) continue;
    entries.push({
      dn: groupDn(group.name),
      attributes: { objectClass: ['top', 'groupOfNames'], cn: [group.name], member: members },
      operational: { entryUUID: [group.id] },
    });
  }
  return entries;
}

function ou(dn: string, name: string): DirectoryEntry {
  return { dn, attributes: { objectClass: ['top', 'organizationalUnit'], ou: [name] } };
}

/** The base DN's own entry, typed by its first RDN. */
function baseEntry(dn: string): DirectoryEntry {
  const first = parseDn(dn)[0]?.[0];
  if (!first) return { dn, attributes: { objectClass: ['top'] } };
  const objectClass =
    first.type === 'dc'
      ? ['top', 'domain']
      : first.type === 'ou'
        ? ['top', 'organizationalUnit']
        : first.type === 'o'
          ? ['top', 'organization']
          : ['top', 'extensibleObject'];
  return { dn, attributes: { objectClass, [first.type]: [first.value] } };
}
