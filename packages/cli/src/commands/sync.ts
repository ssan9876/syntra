import type { ApiClient } from '../client.js';
import { confirmTyped, type Command, type Context } from '../context.js';
import { CliError, EXIT, UsageError, type ExitCode } from '../errors.js';
import { formatDuration, matchId, parseDuration } from '../follow.js';
import { MAX_PAGE_SIZE } from '../client.js';
import { count, field, json, num, short, shortDate, table, text } from '../output.js';
import { resolveSource, type Named } from '../resolve.js';
import { pagingOf, PAGING_OPTIONS, printRows, rowsOf } from './lists.js';
import { reportCancel } from './runs.js';

/**
 * Directory sync runs: list, show the proposed changes, start and follow,
 * apply, cancel. As with provisioning runs, the contract publishes these
 * answers as "a JSON object", so the fields printed are named here.
 */

type Row = Record<string, unknown>;

const CHANGE_LABELS: Record<string, string> = {
  create_user: 'Create user',
  update_user: 'Update user',
  deactivate_user: 'Deactivate user',
  reactivate_user: 'Reactivate user',
  create_group: 'Create group',
  update_group: 'Update group',
  deactivate_group: 'Deactivate group',
  add_member: 'Add group member',
  remove_member: 'Remove group member',
  create_org_unit: 'Create org unit',
  update_org_unit: 'Update org unit',
};

const PLAN_GROUPS: [string, string, readonly string[]][] = [
  ['create', 'creates', ['create_user', 'create_group', 'create_org_unit']],
  ['update', 'updates', ['update_user', 'update_group', 'update_org_unit', 'reactivate_user']],
  ['deactivation', 'deactivations', ['deactivate_user', 'deactivate_group']],
  ['group change', 'group changes', ['add_member', 'remove_member']],
];

function changeSummary(changes: readonly Row[]): string {
  const parts: string[] = [];
  for (const [one, many, types] of PLAN_GROUPS) {
    const n = changes.filter((change) => types.includes(text(change, 'changeType'))).length;
    if (n > 0) parts.push(count(n, one, many));
  }
  return parts.length === 0 ? 'No changes proposed' : parts.join(', ');
}

const summarise = (value: unknown) =>
  value === null || typeof value !== 'object'
    ? '-'
    : Object.entries(value as Row)
        .map(([key, v]) => `${key}: ${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
        .join(', ');

const WORKING = ['queued', 'running', 'applying'];
const APPLIABLE = ['previewed', 'blocked', 'partially_applied'];
const CANCELLABLE = ['queued', 'running', 'applying', 'previewed', 'blocked', 'partially_applied'];

async function resolveSyncRun(client: ApiClient, value: string | undefined): Promise<string> {
  if (value === undefined) throw new UsageError('Missing the sync run id.');
  if (/^[0-9a-f-]{36}$/i.test(value)) return value.toLowerCase();
  const runs = rowsOf(await client.call('getSyncRuns'), 'runs', 'getSyncRuns');
  return matchId(value, runs.map((run) => text(run, 'id')), 'sync run');
}

/** The run and its changes: the first page, or every page with `all`. */
async function readSyncRun(client: ApiClient, id: string, all: boolean): Promise<{ run: Row; changes: Row[] }> {
  const changes: Row[] = [];
  for (let page = 1; ; page += 1) {
    const run = (await client.call('getSyncRunsById', { path: { id }, query: { page, pageSize: MAX_PAGE_SIZE } })) as Row;
    const pageChanges = (field(run, 'changes') as Row[] | undefined) ?? [];
    changes.push(...pageChanges);
    const total = num(run, 'changeTotal');
    if (!all || pageChanges.length === 0 || page * MAX_PAGE_SIZE >= total) return { run, changes };
  }
}

async function sourceNames(client: ApiClient): Promise<Map<string, string>> {
  const sources = rowsOf(await client.call('getSources'), 'sources', 'getSources');
  return new Map(sources.map((source) => [text(source, 'id'), text(source, 'name')]));
}

export const syncListCommand: Command = {
  words: ['sync', 'list'],
  summary: 'List directory sync runs',
  usage: '[--source <id|name>] [--limit <n>] [--json]',
  options: { source: { type: 'string' }, ...PAGING_OPTIONS },
  online: true,
  async run(ctx, values) {
    const client = ctx.client();
    const source = values.source === undefined ? null : await resolveSource(client, values.source as string);
    const runs = rowsOf(
      await client.call('getSyncRuns', source ? { query: { sourceId: source.id } } : {}),
      'runs',
      'getSyncRuns',
    );
    const names = await sourceNames(client);
    const limit = values.limit === undefined ? runs.length : pagingOf(values).limit;
    printRows(
      ctx,
      runs.slice(0, limit),
      [
        { header: 'Id', value: (run) => run.id },
        { header: 'Source', value: (run) => names.get(text(run, 'sourceId')) ?? run.sourceId, max: 32 },
        { header: 'Status', value: (run) => run.status },
        { header: 'Started', value: (run) => run.startedAt },
        { header: 'Finished', value: (run) => run.finishedAt },
        { header: 'Records read', value: (run) => run.recordsRead },
      ],
      'No sync runs yet.',
    );
  },
};

function describeSyncRun(run: Row, changes: readonly Row[], sourceName: string, withChanges: boolean): string {
  const status = text(run, 'status');
  const facts: [string, string][] = [
    ['Status', status === 'previewed' ? 'previewed, waiting for review' : status],
    ['Source', sourceName],
    ['Started', `${shortDate(text(run, 'startedAt'))} UTC`],
    ['Records read', String(num(run, 'recordsRead'))],
    [
      'Changes',
      `${changeSummary(changes)}${num(run, 'changeTotal') > changes.length ? ` (first ${changes.length} of ${num(run, 'changeTotal')}; --all for every change)` : ''}`,
    ],
    ['Proposed', String(num(run, 'proposedTotal'))],
  ];
  if (run.error) facts.push(['Error', text(run, 'error')]);
  if (status === 'blocked') {
    facts.push(['Blocked', text(run, 'blockedReason') || 'no reason recorded']);
    facts.push(['Override', run.requiresConfirmation ? 'apply with --confirm' : 'none; this run cannot be applied']);
  }
  if (num(run, 'mappingFailures') > 0) {
    facts.push(['Not mapped', `${num(run, 'mappingFailures')} of ${num(run, 'recordsRead')} records, left unchanged`]);
  }
  const width = Math.max(...facts.map(([label]) => label.length));
  let out = `Sync run ${text(run, 'id')}\n${facts.map(([label, value]) => `${label.padEnd(width)}  ${value}`).join('\n')}\n`;
  if (withChanges && changes.length > 0) {
    out += `\n${table(changes, [
      { header: 'Change', value: (change) => CHANGE_LABELS[text(change, 'changeType')] ?? change.changeType },
      { header: 'From', value: (change) => summarise(change.before), max: 40 },
      { header: 'To', value: (change) => summarise(change.after), max: 40 },
      { header: 'Status', value: (change) => change.status },
      { header: 'Note', value: (change) => change.message, max: 40 },
    ])}`;
  }
  return out;
}

export const syncShowCommand: Command = {
  words: ['sync', 'show'],
  summary: "Show a sync run's proposed changes",
  usage: '<run-id> [--all] [--json]',
  options: { all: { type: 'boolean' } },
  online: true,
  async run(ctx, values, [runArg]) {
    const client = ctx.client();
    const id = await resolveSyncRun(client, runArg);
    const { run, changes } = await readSyncRun(client, id, values.all === true);
    if (ctx.json) {
      ctx.out(json({ ...run, changes }));
      return;
    }
    const names = await sourceNames(client);
    ctx.out(describeSyncRun(run, changes, names.get(text(run, 'sourceId')) ?? text(run, 'sourceId'), true));
  },
};

export const syncStartCommand: Command = {
  words: ['sync', 'start'],
  summary: 'Start a directory sync for a source, and optionally follow it',
  usage: '--source <id|name> [--follow [--timeout <30m>]] [--json]',
  options: { source: { type: 'string' }, follow: { type: 'boolean' }, timeout: { type: 'string' } },
  online: true,
  async run(ctx, values) {
    const client = ctx.client();
    const source = await resolveSource(client, values.source as string | undefined);
    const timeoutMs = parseDuration(values.timeout as string | undefined, 30 * 60_000);
    const queued = (await client.call('postSourcesByIdRun', { path: { id: source.id } })) as Row;
    const id = text(queued, 'id');
    if (values.follow !== true) {
      if (ctx.json) ctx.out(json(queued));
      else ctx.out(`Sync run ${id} queued for source "${source.name}".\n`);
      return;
    }
    ctx.note(`Sync run ${short(id)} queued for source "${source.name}". Waiting for it to finish…`);
    return followSyncRun(ctx, client, id, source, timeoutMs);
  },
};

async function followSyncRun(ctx: Context, client: ApiClient, id: string, source: Named, timeoutMs: number): Promise<ExitCode> {
  const deadline = ctx.io.now().getTime() + timeoutMs;
  let last = '';
  for (;;) {
    const { run, changes } = await readSyncRun(client, id, false);
    const status = text(run, 'status');
    if (!WORKING.includes(status)) {
      if (ctx.json) ctx.out(json({ ...run, changes }));
      else ctx.out(describeSyncRun(run, changes, source.name, false));
      if (status === 'applied') return EXIT.ok;
      if (status === 'previewed' && num(run, 'proposedTotal') === 0) return EXIT.ok;
      if (APPLIABLE.includes(status)) {
        ctx.note(`Waiting for review. See the changes with syntra sync show ${short(id)}, then apply or cancel it.`);
        return EXIT.waiting;
      }
      return EXIT.failed;
    }
    if (status !== last) ctx.note(`Sync run ${short(id)} is ${status}.`);
    last = status;
    if (ctx.io.now().getTime() >= deadline) {
      throw new CliError(`Sync run ${short(id)} is still ${status} after ${formatDuration(timeoutMs)}.`, EXIT.waiting);
    }
    await ctx.io.sleep(2000);
  }
}

export const syncApplyCommand: Command = {
  words: ['sync', 'apply'],
  summary: 'Apply a sync run that is waiting for review',
  usage: '<run-id> [--yes] [--confirm] [--json]',
  options: { yes: { type: 'boolean', short: 'y' }, confirm: { type: 'boolean' } },
  online: true,
  async run(ctx, values, [runArg]) {
    const client = ctx.client();
    const id = await resolveSyncRun(client, runArg);
    const { run, changes } = await readSyncRun(client, id, false);
    const status = text(run, 'status');
    if (!APPLIABLE.includes(status)) {
      throw new CliError(`Sync run ${short(id)} is ${status}. Only a previewed, blocked or partly applied run can be applied.`, EXIT.refused);
    }
    if (status === 'blocked' && run.requiresConfirmation !== true) {
      throw new CliError(`Sync run ${short(id)} is blocked and cannot be applied: ${text(run, 'blockedReason')}.`, EXIT.refused);
    }
    const proposed = num(run, 'proposedTotal');
    if (proposed === 0) throw new CliError(`Sync run ${short(id)} has nothing left to apply.`, EXIT.refused);

    const names = await sourceNames(client);
    ctx.note(describeSyncRun(run, changes, names.get(text(run, 'sourceId')) ?? text(run, 'sourceId'), false).trimEnd());
    const blocked = status === 'blocked';
    const yes = values.yes === true;
    if (yes && blocked && values.confirm !== true) {
      throw new CliError(`Sync run ${short(id)} is blocked: ${text(run, 'blockedReason')}. Apply it with --confirm.`, EXIT.waiting);
    }
    await confirmTyped(
      ctx,
      blocked
        ? 'Over the deactivation threshold. I have read these numbers. Apply anyway?'
        : `Apply ${count(proposed, 'change', 'changes')}?`,
      short(id),
      yes,
    );
    const result = (await client.call('postSyncRunsByIdApply', {
      path: { id },
      body: blocked ? { confirm: true } : {},
    })) as Row;
    if (ctx.json) ctx.out(json(result));
    else ctx.out(`Sync run ${short(id)} is now ${text(result, 'status')}.\n`);
    const after = text(result, 'status');
    return after === 'applied' ? EXIT.ok : after === 'partially_applied' ? EXIT.waiting : EXIT.failed;
  },
};

export const syncCancelCommand: Command = {
  words: ['sync', 'cancel'],
  summary: 'Cancel a sync run',
  usage: '<run-id> [--yes] [--json]',
  options: { yes: { type: 'boolean', short: 'y' } },
  online: true,
  async run(ctx, values, [runArg]) {
    const client = ctx.client();
    const id = await resolveSyncRun(client, runArg);
    const { run } = await readSyncRun(client, id, false);
    const status = text(run, 'status');
    if (!CANCELLABLE.includes(status) || run.cancelState === 'requested') {
      throw new CliError(
        run.cancelState === 'requested' ? `Sync run ${short(id)} is already stopping.` : `Sync run ${short(id)} is ${status}. It has already finished.`,
        EXIT.refused,
      );
    }
    const working = ['running', 'applying'].includes(status);
    await confirmTyped(
      ctx,
      `Cancel this sync run? ${working ? 'Stops at the next checkpoint. Finished work stays.' : 'Cancels now. Nothing is applied.'}`,
      short(id),
      values.yes === true,
    );
    const result = (await client.call('postSyncRunsByIdCancel', { path: { id }, body: {} })) as Row;
    return reportCancel(ctx, result, `Sync run ${short(id)}`);
  },
};
