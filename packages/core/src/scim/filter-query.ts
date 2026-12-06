import type { ScimCompareOperator, ScimFilterNode, ScimFilterValue, ScimPath } from './filter.js';
import { parseScimPath } from './filter.js';
import { SCIM_GROUP_SCHEMA, SCIM_USER_SCHEMA, ScimError } from './resource.js';

/**
 * A parsed filter, turned into a Prisma `where`.
 *
 * A `where` OBJECT, never SQL text. Every value a client sent travels as a
 * bound parameter, and the query runs through the tenant client like every
 * other read, so row-level security scopes it to the caller's tenant with no
 * help from this file.
 *
 * ONLY WHAT SYNTRA STORES. Each resource has a table of the attributes it can
 * answer for. Anything else -- `title`, `addresses`, an enterprise extension --
 * is `400 invalidFilter` naming the attribute: a filter half-understood and
 * applied wrongly returns the wrong users, and the client believes the answer.
 */

export type ScimResourceKind = 'User' | 'Group';
type Where = Record<string, unknown>;

/**
 * Matches no row, and every row. Spelled as a condition on `id`, which every
 * model a filter reaches has (User, Group, GroupMembership): Prisma reads an
 * empty `OR: []` nested inside another condition as no condition at all, so
 * `members.value eq "not-a-uuid"` matched every group with a member.
 */
const NOTHING: Where = { id: { in: [] } };
const EVERYTHING: Where = { NOT: NOTHING };

/**
 * The value as literal text inside a LIKE pattern. Prisma builds `co`, `sw`
 * and `ew` as `LIKE '%' || value || '%'` and escapes nothing, so `%` and `_`
 * from a client would otherwise be wildcards. Backslash is PostgreSQL's
 * default LIKE escape character.
 */
const likeLiteral = (value: string): string => value.replace(/[\\%_]/g, (char) => `\\${char}`);

/**
 * A case-insensitive `equals` that matches `value` and nothing else.
 *
 * Prisma builds `equals` with `mode: 'insensitive'` as `ILIKE` on PostgreSQL,
 * so a bare `{ equals: 'a_a', mode: 'insensitive' }` also finds `ada`. For a
 * SCIM correlation filter that is the wrong account, and the IdP PATCHes it.
 */
export function caseInsensitiveEquals(value: string) {
  return { equals: likeLiteral(value), mode: 'insensitive' as const };
}

type Leaf =
  /** A text column. `absent` is how "no value" is stored. */
  | { type: 'string'; at: (condition: unknown) => Where; caseExact: boolean; absent: null | '' | 'never'; sort?: string }
  | { type: 'uuid'; at: (condition: unknown) => Where; sort?: string }
  | { type: 'date'; at: (condition: unknown) => Where; sort?: string }
  /** `active`, which is `status = 'active'`. */
  | { type: 'active' }
  /** A sub-attribute with one fixed value for every stored element. */
  | { type: 'constant'; value: string | boolean };

interface MultiValued {
  leaves: Record<string, Leaf>;
  /** Lifts a condition on one element to a condition on the resource. */
  some: (element: Where) => Where;
}

interface Scope {
  /** Keyed by the lower-cased name: SCIM attribute names are case-insensitive. */
  leaves: Record<string, Leaf>;
  multi: Record<string, MultiValued>;
  /** The same attributes as a client writes them, for refusals. */
  names: { filter: string[]; sort: string[] };
}

const column = (field: string) => (condition: unknown) => ({ [field]: condition });

const SCOPES: Record<ScimResourceKind, Scope> = {
  User: {
    leaves: {
      id: { type: 'uuid', at: column('id'), sort: 'id' },
      username: { type: 'string', at: column('login'), caseExact: false, absent: 'never', sort: 'login' },
      externalid: { type: 'string', at: column('sourceAnchor'), caseExact: true, absent: null, sort: 'sourceAnchor' },
      displayname: { type: 'string', at: column('displayName'), caseExact: false, absent: 'never', sort: 'displayName' },
      active: { type: 'active' },
      'meta.created': { type: 'date', at: column('createdAt'), sort: 'createdAt' },
      'meta.lastmodified': { type: 'date', at: column('updatedAt'), sort: 'updatedAt' },
    },
    multi: {
      // ONE address is stored, and it is reported as the primary work
      // address. `type` and `primary` are therefore the same for every user
      // who has an address at all.
      emails: {
        leaves: {
          value: { type: 'string', at: column('email'), caseExact: false, absent: '', sort: 'email' },
          type: { type: 'constant', value: 'work' },
          primary: { type: 'constant', value: true },
        },
        some: (element) => ({ AND: [{ email: { not: '' } }, element] }),
      },
    },
    names: {
      filter: [
        'id', 'userName', 'externalId', 'displayName', 'active',
        'emails.value', 'emails.type', 'emails.primary', 'meta.created', 'meta.lastModified',
      ],
      sort: [
        'id', 'userName', 'externalId', 'displayName', 'emails.value',
        'meta.created', 'meta.lastModified',
      ],
    },
  },
  Group: {
    leaves: {
      id: { type: 'uuid', at: column('id'), sort: 'id' },
      displayname: { type: 'string', at: column('name'), caseExact: false, absent: 'never', sort: 'name' },
      externalid: { type: 'string', at: column('sourceAnchor'), caseExact: true, absent: null, sort: 'sourceAnchor' },
    },
    multi: {
      members: {
        leaves: {
          value: { type: 'uuid', at: column('userId') },
          display: {
            type: 'string',
            at: (condition) => ({ user: { displayName: condition } }),
            caseExact: false,
            absent: 'never',
          },
          type: { type: 'constant', value: 'User' },
        },
        some: (element) => ({ memberships: { some: element } }),
      },
    },
    names: {
      filter: ['id', 'displayName', 'externalId', 'members.value', 'members.display', 'members.type'],
      sort: ['id', 'displayName', 'externalId'],
    },
  },
};

const CORE_SCHEMA: Record<ScimResourceKind, string> = {
  User: SCIM_USER_SCHEMA,
  Group: SCIM_GROUP_SCHEMA,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function describe(path: ScimPath): string {
  return `${path.attribute}${path.filter === null ? '' : '[...]'}${path.sub === null ? '' : `.${path.sub}`}`;
}

function unsupported(path: ScimPath, kind: ScimResourceKind, scimType: string): ScimError {
  return new ScimError(
    400,
    scimType,
    `'${describe(path)}' is not supported on ${kind}. Supported: ${SCOPES[kind].names.filter.join(', ')}`,
  );
}

function assertSchema(path: ScimPath, kind: ScimResourceKind, scimType: string): void {
  if (path.schema !== null && path.schema.toLowerCase() !== CORE_SCHEMA[kind].toLowerCase()) {
    throw new ScimError(400, scimType, `Schema '${path.schema}' is not supported on ${kind}`);
  }
}

const operatorRefused = (op: string, name: string) =>
  new ScimError(400, 'invalidFilter', `'${op}' is not supported on '${name}'`);

function compareLeaf(leaf: Leaf, name: string, op: ScimCompareOperator, value: ScimFilterValue): Where {
  switch (leaf.type) {
    case 'string': {
      if (value === null) {
        if (op !== 'eq' && op !== 'ne') throw operatorRefused(op, name);
        const missing = leaf.absent === 'never' ? NOTHING : leaf.at(leaf.absent);
        return op === 'eq' ? missing : { NOT: missing };
      }
      if (typeof value !== 'string') {
        throw new ScimError(400, 'invalidFilter', `'${name}' is compared with a quoted string`);
      }
      const mode = leaf.caseExact ? {} : { mode: 'insensitive' };
      const equal = leaf.caseExact ? { equals: value } : caseInsensitiveEquals(value);
      switch (op) {
        case 'eq':
          return leaf.at(equal);
        case 'ne':
          // `NOT (column = value)` is NULL for a row with no value, and a row
          // with no value is certainly not equal to one.
          return leaf.absent === null
            ? { OR: [leaf.at(null), { NOT: leaf.at(equal) }] }
            : { NOT: leaf.at(equal) };
        case 'co':
          return leaf.at({ contains: likeLiteral(value), ...mode });
        case 'sw':
          return leaf.at({ startsWith: likeLiteral(value), ...mode });
        case 'ew':
          return leaf.at({ endsWith: likeLiteral(value), ...mode });
        default:
          // Ordering text depends on a collation the client cannot see.
          throw operatorRefused(op, name);
      }
    }
    case 'uuid': {
      if (op !== 'eq' && op !== 'ne') throw operatorRefused(op, name);
      // An id that is not a UUID is nobody's id. Answered here: the column is
      // a `uuid`, and the database refuses to compare it with other text.
      if (typeof value !== 'string' || !UUID.test(value)) return op === 'eq' ? NOTHING : EVERYTHING;
      return op === 'eq' ? leaf.at(value) : { NOT: leaf.at(value) };
    }
    case 'date': {
      if (typeof value !== 'string' || !DATE_TIME.test(value) || Number.isNaN(Date.parse(value))) {
        throw new ScimError(400, 'invalidFilter', `'${name}' is compared with a dateTime such as "2026-01-31T09:00:00Z"`);
      }
      const when = new Date(value);
      switch (op) {
        case 'eq':
          return leaf.at(when);
        case 'ne':
          return { NOT: leaf.at(when) };
        case 'gt':
          return leaf.at({ gt: when });
        case 'ge':
          return leaf.at({ gte: when });
        case 'lt':
          return leaf.at({ lt: when });
        case 'le':
          return leaf.at({ lte: when });
        default:
          throw operatorRefused(op, name);
      }
    }
    case 'active': {
      if (op !== 'eq' && op !== 'ne') throw operatorRefused(op, name);
      const wanted = booleanOf(value, name);
      return (op === 'eq') === wanted ? { status: 'active' } : { NOT: { status: 'active' } };
    }
    case 'constant': {
      if (typeof leaf.value === 'boolean') {
        if (op !== 'eq' && op !== 'ne') throw operatorRefused(op, name);
        return (booleanOf(value, name) === leaf.value) === (op === 'eq') ? EVERYTHING : NOTHING;
      }
      if (typeof value !== 'string') {
        throw new ScimError(400, 'invalidFilter', `'${name}' is compared with a quoted string`);
      }
      const stored = leaf.value.toLowerCase();
      const asked = value.toLowerCase();
      const verdict =
        op === 'eq' ? stored === asked
        : op === 'ne' ? stored !== asked
        : op === 'co' ? stored.includes(asked)
        : op === 'sw' ? stored.startsWith(asked)
        : op === 'ew' ? stored.endsWith(asked)
        : null;
      if (verdict === null) throw operatorRefused(op, name);
      return verdict ? EVERYTHING : NOTHING;
    }
  }
}

/** `true` and `false`, and the strings Entra writes for them. */
function booleanOf(value: ScimFilterValue, name: string): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  throw new ScimError(400, 'invalidFilter', `'${name}' is compared with true or false`);
}

function presentLeaf(leaf: Leaf): Where {
  if (leaf.type === 'string' && leaf.absent !== 'never') return { NOT: leaf.at(leaf.absent) };
  return EVERYTHING;
}

/** A condition on one element of a multi-valued attribute. */
function elementWhere(node: ScimFilterNode, multi: MultiValued, owner: ScimPath, kind: ScimResourceKind): Where {
  switch (node.kind) {
    case 'and':
      return { AND: [elementWhere(node.left, multi, owner, kind), elementWhere(node.right, multi, owner, kind)] };
    case 'or':
      return { OR: [elementWhere(node.left, multi, owner, kind), elementWhere(node.right, multi, owner, kind)] };
    case 'not':
      return { NOT: elementWhere(node.operand, multi, owner, kind) };
    case 'valuePath':
      throw unsupported(node.path, kind, 'invalidFilter');
    case 'compare':
    case 'present': {
      const leaf = node.path.sub === null && node.path.schema === null
        ? multi.leaves[node.path.attribute.toLowerCase()]
        : undefined;
      const name = `${owner.attribute}.${node.path.attribute}`;
      if (leaf === undefined) {
        throw unsupported({ ...owner, filter: null, sub: describe(node.path) }, kind, 'invalidFilter');
      }
      return node.kind === 'present' ? presentLeaf(leaf) : compareLeaf(leaf, name, node.op, node.value);
    }
  }
}

function resolve(
  path: ScimPath,
  kind: ScimResourceKind,
): { leaf: Leaf; lift: (where: Where) => Where } | { multi: MultiValued } {
  assertSchema(path, kind, 'invalidFilter');
  const scope = SCOPES[kind];
  const attribute = path.attribute.toLowerCase();

  const multi = scope.multi[attribute];
  if (multi !== undefined) {
    const inner = path.filter === null ? EVERYTHING : elementWhere(path.filter, multi, path, kind);
    // `emails eq "a@b"` reads the value, as `emails.value` does.
    if (path.sub === null && path.filter !== null) return { multi: { ...multi, some: (w) => multi.some({ AND: [inner, w] }) } };
    const leaf = multi.leaves[(path.sub ?? 'value').toLowerCase()];
    if (leaf === undefined) throw unsupported(path, kind, 'invalidFilter');
    return { leaf, lift: (where) => multi.some({ AND: [inner, where] }) };
  }

  if (path.filter !== null) throw unsupported(path, kind, 'invalidFilter');
  const leaf = scope.leaves[path.sub === null ? attribute : `${attribute}.${path.sub.toLowerCase()}`];
  if (leaf === undefined) throw unsupported(path, kind, 'invalidFilter');
  return { leaf, lift: (where) => where };
}

function nodeWhere(node: ScimFilterNode, kind: ScimResourceKind): Where {
  switch (node.kind) {
    case 'and':
      return { AND: [nodeWhere(node.left, kind), nodeWhere(node.right, kind)] };
    case 'or':
      return { OR: [nodeWhere(node.left, kind), nodeWhere(node.right, kind)] };
    case 'not':
      return { NOT: nodeWhere(node.operand, kind) };
    case 'valuePath': {
      const target = resolve(node.path, kind);
      if (!('multi' in target)) throw unsupported(node.path, kind, 'invalidFilter');
      return target.multi.some(EVERYTHING);
    }
    case 'present': {
      const target = resolve(node.path, kind);
      if ('multi' in target) return target.multi.some(EVERYTHING);
      return target.lift(presentLeaf(target.leaf));
    }
    case 'compare': {
      const target = resolve(node.path, kind);
      if ('multi' in target) throw unsupported(node.path, kind, 'invalidFilter');
      return target.lift(compareLeaf(target.leaf, describe(node.path), node.op, node.value));
    }
  }
}

/**
 * The Prisma `where` for a filter on `kind`. `null` (no filter) matches every
 * resource. Throws `400 invalidFilter` for an attribute or operator Syntra
 * cannot answer for.
 */
export function scimFilterWhere(node: ScimFilterNode | null, kind: ScimResourceKind): Where {
  return node === null ? {} : nodeWhere(node, kind);
}

/**
 * `sortBy` and `sortOrder` (RFC 7644 §3.4.2.3) as a Prisma `orderBy`.
 *
 * ALWAYS A TOTAL ORDER: the id is the last key whatever the client asked for.
 * Without it two rows that tie have no defined order between pages, so a
 * provisioning walk sees one twice and never sees another.
 *
 * Resources with no value sort last ascending and first descending, as the
 * RFC asks. Text is ordered by the database's collation.
 */
export function scimOrderBy(
  kind: ScimResourceKind,
  sortBy: string | undefined,
  sortOrder: string | undefined,
  fallback: Record<string, 'asc' | 'desc'>[],
): Record<string, unknown>[] {
  if (sortBy === undefined || sortBy.trim() === '') return fallback;

  const order = (sortOrder ?? 'ascending').toLowerCase();
  if (order !== 'ascending' && order !== 'descending') {
    throw new ScimError(400, 'invalidValue', 'sortOrder must be ascending or descending');
  }
  const direction = order === 'ascending' ? 'asc' : 'desc';

  const path = parseScimPath(sortBy.trim());
  assertSchema(path, kind, 'invalidPath');
  const scope = SCOPES[kind];
  const attribute = path.attribute.toLowerCase();
  const leaf =
    path.filter !== null
      ? undefined
      : scope.multi[attribute] !== undefined
        ? scope.multi[attribute].leaves[(path.sub ?? 'value').toLowerCase()]
        : scope.leaves[path.sub === null ? attribute : `${attribute}.${path.sub.toLowerCase()}`];
  const field = leaf !== undefined && 'sort' in leaf ? leaf.sort : undefined;
  if (field === undefined) {
    throw new ScimError(
      400,
      'invalidPath',
      `Cannot sort ${kind} by '${describe(path)}'. Supported: ${scope.names.sort.join(', ')}`,
    );
  }

  const nullable = leaf !== undefined && leaf.type === 'string' && leaf.absent === null;
  const key = nullable
    ? { [field]: { sort: direction, nulls: direction === 'asc' ? 'last' : 'first' } }
    : { [field]: direction };
  return field === 'id' ? [key] : [key, { id: 'asc' }];
}
