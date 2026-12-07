import type { ParseArgsOptionsConfig } from 'node:util';
import type { Command, Context, Values } from '../context.js';
import { UsageError } from '../errors.js';
import type { OperationId, Operations } from '../generated/api.js';
import { json, table, text, type Column } from '../output.js';

type Row = Record<string, unknown>;

/** `--limit`, `--all`: one page of 50 unless asked for more. */
export const PAGING_OPTIONS: ParseArgsOptionsConfig = {
  limit: { type: 'string' },
  all: { type: 'boolean' },
};

export const DEFAULT_LIMIT = 50;

export function pagingOf(values: Values): { limit: number; all: boolean } {
  const all = values.all === true;
  if (values.limit === undefined) return { limit: DEFAULT_LIMIT, all };
  const limit = Number(values.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new UsageError(`--limit must be a whole number above 0, not "${String(values.limit)}".`);
  if (all) throw new UsageError('Use --limit or --all, not both.');
  return { limit, all };
}

/** The rows as a table, or as a JSON array with `--json`. `empty` when there are none. */
export function printRows(ctx: Context, rows: readonly Row[], columns: readonly Column<Row>[], empty: string): void {
  if (ctx.json) {
    ctx.out(json(rows));
    return;
  }
  if (rows.length === 0) {
    ctx.out(`${empty}\n`);
    return;
  }
  ctx.out(table(rows, columns));
}

/** Said on stderr when a list was cut short, so a script reading stdout is not misled by a table. */
function noteTruncated(ctx: Context, shown: number, total: number, noun: string): void {
  if (total > shown) ctx.note(`Showing ${shown} of ${total} ${noun}. Use --limit or --all for more.`);
}

const nameOf = (row: Row) => `${text(row, 'givenName')} ${text(row, 'familyName')}`.trim();

interface PagedList {
  words: string[];
  summary: string;
  operationId: OperationId;
  rowsKey: string;
  noun: string;
  columns: Column<Row>[];
  /** Extra filters, by flag, as query parameters. */
  filters?: Record<string, { query: string; values?: readonly string[] }>;
}

function pagedList(spec: PagedList): Command {
  const filterOptions: ParseArgsOptionsConfig = {};
  for (const flag of Object.keys(spec.filters ?? {})) filterOptions[flag] = { type: 'string' };
  const filterUsage = Object.entries(spec.filters ?? {})
    .map(([flag, filter]) => ` [--${flag} ${filter.values ? filter.values.join('|') : '<text>'}]`)
    .join('');
  return {
    words: spec.words,
    summary: spec.summary,
    usage: `${filterUsage} [--limit <n> | --all] [--json]`,
    options: { ...PAGING_OPTIONS, ...filterOptions },
    online: true,
    async run(ctx, values) {
      const query: Record<string, string> = {};
      for (const [flag, filter] of Object.entries(spec.filters ?? {})) {
        const value = values[flag];
        if (typeof value !== 'string') continue;
        if (filter.values && !filter.values.includes(value)) {
          throw new UsageError(`--${flag} must be one of ${filter.values.join(', ')}, not "${value}".`);
        }
        query[filter.query] = value;
      }
      const paging = pagingOf(values);
      const { rows, total } = await ctx
        .client()
        .paged(spec.operationId, spec.rowsKey, query as Operations[typeof spec.operationId]['query'], paging);
      printRows(ctx, rows, spec.columns, `No ${spec.noun} found.`);
      noteTruncated(ctx, rows.length, total, spec.noun);
    },
  };
}

interface PlainList {
  words: string[];
  summary: string;
  operationId: OperationId;
  rowsKey: string;
  noun: string;
  columns: Column<Row>[];
}

/** A list the API returns whole. `--limit` cuts it here; `--all` is the default. */
function plainList(spec: PlainList): Command {
  return {
    words: spec.words,
    summary: spec.summary,
    usage: '[--limit <n>] [--json]',
    options: PAGING_OPTIONS,
    online: true,
    async run(ctx, values) {
      const body = (await ctx.client().call(spec.operationId)) as Record<string, unknown>;
      const rows = rowsOf(body, spec.rowsKey, spec.operationId);
      const limit = values.limit === undefined ? rows.length : pagingOf(values).limit;
      printRows(ctx, rows.slice(0, limit), spec.columns, `No ${spec.noun} found.`);
      noteTruncated(ctx, Math.min(limit, rows.length), rows.length, spec.noun);
    },
  };
}

export function rowsOf(body: unknown, key: string, operation: string): Row[] {
  const rows = (body as Record<string, unknown> | null)?.[key];
  if (!Array.isArray(rows)) throw new UsageError(`The answer of ${operation} has no "${key}" list. Is the server older than this CLI?`);
  return rows as Row[];
}

const STATUS = { query: 'status', values: ['active', 'inactive'] } as const;
const SEARCH = { query: 'q' } as const;

export const peopleCommand = pagedList({
  words: ['people'],
  summary: 'List people',
  operationId: 'getPersons',
  rowsKey: 'persons',
  noun: 'people',
  filters: { search: SEARCH, status: STATUS },
  columns: [
    { header: 'Id', value: (row) => row.id },
    { header: 'Name', value: nameOf, max: 40 },
    { header: 'Business email', value: (row) => row.businessEmail, max: 40 },
    { header: 'Status', value: (row) => row.status },
  ],
});

export const accountsCommand = pagedList({
  words: ['accounts'],
  summary: 'List user accounts',
  operationId: 'getUsers',
  rowsKey: 'users',
  noun: 'accounts',
  filters: { search: SEARCH, status: STATUS },
  columns: [
    { header: 'Id', value: (row) => row.id },
    { header: 'Login', value: (row) => row.login, max: 32 },
    { header: 'Display name', value: (row) => row.displayName, max: 32 },
    { header: 'Email', value: (row) => row.email, max: 40 },
    { header: 'Kind', value: (row) => row.kind },
    { header: 'Status', value: (row) => row.status },
  ],
});

export const groupsCommand = pagedList({
  words: ['groups'],
  summary: 'List groups',
  operationId: 'getGroups',
  rowsKey: 'groups',
  noun: 'groups',
  filters: { search: SEARCH, status: STATUS },
  columns: [
    { header: 'Id', value: (row) => row.id },
    { header: 'Name', value: (row) => row.name, max: 40 },
    { header: 'Status', value: (row) => row.status },
    { header: 'Description', value: (row) => row.description, max: 50 },
  ],
});

export const workCommand = pagedList({
  words: ['work'],
  summary: 'List employee work: onboarding, offboarding and failures waiting on someone',
  operationId: 'getEmployeeWork',
  rowsKey: 'items',
  noun: 'work items',
  filters: {
    search: SEARCH,
    kind: { query: 'kind', values: ['onboarding', 'offboarding', 'failed'] },
    lane: { query: 'lane', values: ['action', 'waiting', 'blocked', 'overdue'] },
  },
  columns: [
    { header: 'Person', value: (row) => row.personName, max: 32 },
    { header: 'Kind', value: (row) => row.kind },
    { header: 'Lane', value: (row) => row.lane },
    { header: 'Status', value: (row) => row.status },
    { header: 'Summary', value: (row) => row.summary, max: 60 },
    { header: 'Updated', value: (row) => row.updatedAt },
  ],
});

export const applicationsCommand = plainList({
  words: ['applications'],
  summary: 'List applications',
  operationId: 'getApplications',
  rowsKey: 'applications',
  noun: 'applications',
  columns: [
    { header: 'Id', value: (row) => row.id },
    { header: 'Name', value: (row) => row.name, max: 40 },
    { header: 'Slug', value: (row) => row.slug },
    { header: 'Type', value: (row) => row.type },
    { header: 'Status', value: (row) => row.status },
  ],
});

export const targetsCommand = plainList({
  words: ['targets'],
  summary: 'List target systems',
  operationId: 'getTargets',
  rowsKey: 'targets',
  noun: 'targets',
  columns: [
    { header: 'Id', value: (row) => row.id },
    { header: 'Name', value: (row) => row.name, max: 32 },
    { header: 'Type', value: (row) => row.type },
    { header: 'Enabled', value: (row) => row.enabled },
    { header: 'Writes', value: (row) => (row.externalWritesPausedAt ? 'stopped' : 'on') },
    { header: 'Last run', value: (row) => row.lastRunAt },
  ],
});

export const sourcesCommand = plainList({
  words: ['sources'],
  summary: 'List directory sources',
  operationId: 'getSources',
  rowsKey: 'sources',
  noun: 'sources',
  columns: [
    { header: 'Id', value: (row) => row.id },
    { header: 'Name', value: (row) => row.name, max: 32 },
    { header: 'Type', value: (row) => row.type },
    { header: 'Enabled', value: (row) => row.enabled },
    { header: 'Auto-apply', value: (row) => row.autoApply },
    { header: 'Last run', value: (row) => row.lastRunAt },
  ],
});

export const incidentsCommand = plainList({
  words: ['incidents'],
  summary: 'List open incidents',
  operationId: 'getIncidents',
  rowsKey: 'incidents',
  noun: 'incidents',
  columns: [
    { header: 'Kind', value: (row) => row.kind },
    { header: 'Severity', value: (row) => row.severity },
    { header: 'Count', value: (row) => row.count },
    { header: 'Title', value: (row) => row.title, max: 60 },
    { header: 'Last seen', value: (row) => row.lastAt },
  ],
});
