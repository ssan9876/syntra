import type { ApiClient } from '../client.js';
import { confirmTyped, type Command, type Context } from '../context.js';
import { ApiError, CliError, EXIT, UsageError, type ExitCode } from '../errors.js';
import { formatDuration, matchId, parseDuration } from '../follow.js';
import { count, field, json, num, short, shortDate, table, text } from '../output.js';
import { resolveTarget, type Named } from '../resolve.js';
import { pagingOf, PAGING_OPTIONS, printRows, rowsOf } from './lists.js';

/**
 * Provisioning runs: list, show the plan, start and follow, apply, cancel.
 *
 * The answers are read as loose rows and the fields printed are named one by
 * one, from before the contract described these responses; `--json` prints
 * the answer as the API sent it.
 */

type Row = Record<string, unknown>;

/** What the plan does, in the console's words, by action type. */
const ACTION_LABELS: Record<string, string> = {
  create_account: 'Create account',
  update_account: 'Update account',
  rename_account: 'Rename account',
  enable_account: 'Enable account',
  disable_account: 'Disable account',
  archive_account: 'Archive account',
  grant_entitlement: 'Add to group',
  revoke_entitlement: 'Remove from group',
  deactivate_syntra_user: 'Deactivate sign-in',
  reactivate_syntra_user: 'Reactivate sign-in',
};

const PLAN_GROUPS: [string, string, readonly string[]][] = [
  ['create', 'creates', ['create_account']],
  ['update', 'updates', ['update_account', 'rename_account']],
  ['enable', 'enables', ['enable_account', 'reactivate_syntra_user']],
  ['disable', 'disables', ['disable_account', 'archive_account', 'deactivate_syntra_user']],
  ['group change', 'group changes', ['grant_entitlement', 'revoke_entitlement']],
];

/** `3 creates, 1 update, 2 disables, 4 group changes`, or `No changes proposed`. */
export function planSummary(actions: readonly Row[]): string {
  const parts: string[] = [];
  for (const [one, many, types] of PLAN_GROUPS) {
    const n = actions.filter((action) => types.includes(text(action, 'actionType'))).length;
    if (n > 0) parts.push(count(n, one, many));
  }
  const other = actions.filter((action) => !PLAN_GROUPS.some(([, , types]) => types.includes(text(action, 'actionType')))).length;
  if (other > 0) parts.push(count(other, 'other change', 'other changes'));
  return parts.length === 0 ? 'No changes proposed' : parts.join(', ');
}

/** The same from a run list row's counters, which the list carries instead of actions. */
function countsSummary(run: Row): string {
  const sum = (...keys: string[]) => keys.reduce((total, key) => total + num(run, key), 0);
  const parts: [number, string, string][] = [
    [sum('createAccountCount'), 'create', 'creates'],
    [sum('updateAccountCount', 'renameAccountCount'), 'update', 'updates'],
    [sum('enableAccountCount', 'reactivateSyntraUserCount'), 'enable', 'enables'],
    [sum('disableAccountCount', 'archiveAccountCount', 'deactivateSyntraUserCount'), 'disable', 'disables'],
    [sum('grantEntitlementCount', 'revokeEntitlementCount'), 'group change', 'group changes'],
  ];
  const said = parts.filter(([n]) => n > 0).map(([n, one, many]) => count(n, one, many));
  return said.length === 0 ? '-' : said.join(', ');
}

const personName = (action: Row) => {
  const person = field(action, 'person');
  if (!person) return '-';
  return `${text(person, 'givenName')} ${text(person, 'familyName')}`.trim() || text(person, 'id');
};

const APPLIABLE = ['previewed', 'blocked'];
const WORKING = ['running', 'applying'];
const CANCELLABLE = ['running', 'previewed', 'blocked', 'applying'];

const TARGET_OPTION = { target: { type: 'string' } } as const;

async function runsOf(client: ApiClient, target: Named): Promise<Row[]> {
  return rowsOf(await client.call('getTargetsByIdRuns', { path: { id: target.id } }), 'runs', 'getTargetsByIdRuns');
}

async function resolveRun(client: ApiClient, target: Named, value: string | undefined): Promise<string> {
  if (value === undefined) throw new UsageError('Missing the run id.');
  if (/^[0-9a-f-]{36}$/i.test(value)) return value.toLowerCase();
  return matchId(value, (await runsOf(client, target)).map((run) => text(run, 'id')), 'run');
}

async function readRun(client: ApiClient, target: Named, runId: string): Promise<Row> {
  return (await client.call('getTargetsByIdRunsByRunId', { path: { id: target.id, runId } })) as Row;
}

export const runsListCommand: Command = {
  words: ['runs', 'list'],
  summary: "List a target's most recent provisioning runs",
  usage: '--target <id|name> [--limit <n>] [--json]',
  options: { ...TARGET_OPTION, ...PAGING_OPTIONS },
  online: true,
  async run(ctx, values) {
    const client = ctx.client();
    const target = await resolveTarget(client, values.target as string | undefined);
    const runs = await runsOf(client, target);
    const limit = values.limit === undefined ? runs.length : pagingOf(values).limit;
    printRows(
      ctx,
      runs.slice(0, limit),
      [
        { header: 'Id', value: (run) => run.id },
        { header: 'Status', value: (run) => run.status },
        { header: 'Started', value: (run) => run.startedAt },
        { header: 'Finished', value: (run) => run.finishedAt },
        { header: 'Plan', value: countsSummary, max: 60 },
        { header: 'Held', value: (run) => run.heldActions },
      ],
      `No runs for target "${target.name}" yet.`,
    );
  },
};

export const runsShowCommand: Command = {
  words: ['runs', 'show'],
  summary: "Show a provisioning run's plan: creates, updates, disables, group changes",
  usage: '<run-id> --target <id|name> [--json]',
  options: TARGET_OPTION,
  online: true,
  async run(ctx, values, [runArg]) {
    const client = ctx.client();
    const target = await resolveTarget(client, values.target as string | undefined);
    const run = await readRun(client, target, await resolveRun(client, target, runArg));
    if (ctx.json) {
      ctx.out(json(run));
      return;
    }
    ctx.out(describeRun(run, target, true));
  },
};

/** The run's facts, its plan in one line, why it is held, and (with `actions`) every action. */
export function describeRun(run: Row, target: Named, actions: boolean): string {
  const list = (field(run, 'actions') as Row[] | undefined) ?? [];
  const lines: string[] = [`Run ${text(run, 'id')} on target "${target.name}"`];
  const status = text(run, 'status');
  const facts: [string, string][] = [
    ['Status', status === 'previewed' ? 'previewed, waiting for review' : status],
    ['Started', `${shortDate(text(run, 'startedAt'))} UTC`],
    ['Plan', planSummary(list)],
  ];
  if (run.error) facts.push(['Error', text(run, 'error')]);
  if (status === 'blocked') {
    facts.push(['Blocked', text(run, 'blockedReason') || 'no reason recorded']);
    facts.push(['Override', run.requiresConfirmation ? 'apply with --confirm' : 'none; fix the cause and run again']);
  }
  if (num(run, 'capabilityRefusedCount') > 0) {
    facts.push(['Refused', `${count(num(run, 'capabilityRefusedCount'), 'action', 'actions')}: ${text(run, 'capabilityRefusal')}`]);
  }
  const exceptions = (field(run, 'exceptions') as Row[] | undefined) ?? [];
  if (exceptions.length > 0) facts.push(['Exceptions', `${count(exceptions.length, 'person', 'people')} left out of this run`]);
  const width = Math.max(...facts.map(([label]) => label.length));
  lines.push(...facts.map(([label, value]) => `${label.padEnd(width)}  ${value}`));
  let out = `${lines.join('\n')}\n`;
  if (actions && list.length > 0) {
    out += `\n${table(list, [
      { header: 'Person', value: personName, max: 32 },
      { header: 'Action', value: (action) => ACTION_LABELS[text(action, 'actionType')] ?? action.actionType },
      { header: 'Status', value: (action) => action.status },
      { header: 'Confirm', value: (action) => (action.requiresConfirmation ? 'needed' : '') },
      { header: 'Note', value: (action) => action.message, max: 60 },
    ])}`;
  }
  return out;
}

export const runsStartCommand: Command = {
  words: ['runs', 'start'],
  summary: 'Start a provisioning run for a target, and optionally follow it',
  usage: '--target <id|name> [--follow [--timeout <30m>]] [--json]',
  options: { ...TARGET_OPTION, follow: { type: 'boolean' }, timeout: { type: 'string' } },
  online: true,
  async run(ctx, values) {
    const client = ctx.client();
    const target = await resolveTarget(client, values.target as string | undefined);
    const timeoutMs = parseDuration(values.timeout as string | undefined, 30 * 60_000);
    // The server's clock, so a run is matched by when the SERVER started it.
    const requested = await client.send('postTargetsByIdRuns', { path: { id: target.id } });
    const since = serverTime(requested.headers.date, ctx.io.now());
    const jobId = text(requested.body, 'jobId');
    if (values.follow !== true) {
      if (ctx.json) ctx.out(json({ target, jobId }));
      else ctx.out(`Run requested for target "${target.name}". Follow it with syntra runs list --target "${target.name}".\n`);
      return;
    }
    ctx.note(`Run requested for target "${target.name}". Waiting for it to finish…`);
    return followProvisionRun(ctx, client, target, since, timeoutMs);
  },
};

function serverTime(header: string | undefined, fallback: Date): number {
  const parsed = header ? Date.parse(header) : NaN;
  // `Date` has whole seconds; a run started in the same second must still match.
  return (Number.isNaN(parsed) ? fallback.getTime() : parsed) - 2000;
}

const POLL_MS = 2000;

async function followProvisionRun(ctx: Context, client: ApiClient, target: Named, since: number, timeoutMs: number): Promise<ExitCode> {
  const deadline = ctx.io.now().getTime() + timeoutMs;
  let runId: string | null = null;
  let lastStatus = '';
  for (;;) {
    if (runId === null) {
      const started = (await runsOf(client, target)).find((run) => Date.parse(text(run, 'startedAt')) >= since);
      if (started) {
        runId = text(started, 'id');
        ctx.note(`Run ${short(runId)} started.`);
      } else {
        // The job skips rather than starts when a run is still waiting for
        // review, and says so on the target.
        const targets = rowsOf(await client.call('getTargets'), 'targets', 'getTargets');
        const row = targets.find((candidate) => text(candidate, 'id') === target.id);
        const skippedAt = Date.parse(text(row, 'lastSkippedAt'));
        if (row && !Number.isNaN(skippedAt) && skippedAt >= since) {
          const reason = text(row, 'lastSkipReason').replace(/^Skipped:\s*/i, '');
          throw new CliError(
            `Skipped: ${reason}`,
            /review|confirm|waiting/i.test(reason) ? EXIT.waiting : EXIT.failed,
          );
        }
      }
    }
    if (runId !== null) {
      const run = await readRun(client, target, runId);
      const status = text(run, 'status');
      if (status !== lastStatus && WORKING.includes(status)) ctx.note(`Run ${short(runId)} is ${status}.`);
      lastStatus = status;
      if (!WORKING.includes(status)) return reportFinished(ctx, run, target);
    }
    if (ctx.io.now().getTime() >= deadline) {
      throw new CliError(
        runId === null
          ? `No run started for target "${target.name}" within ${formatDuration(timeoutMs)}. Check that background jobs are running.`
          : `Run ${short(runId)} is still ${lastStatus} after ${formatDuration(timeoutMs)}.`,
        EXIT.waiting,
      );
    }
    await ctx.io.sleep(POLL_MS);
  }
}

/** A run that stopped working, said as what it needs next. */
function reportFinished(ctx: Context, run: Row, target: Named): ExitCode {
  const status = text(run, 'status');
  const actions = (field(run, 'actions') as Row[] | undefined) ?? [];
  const proposed = actions.filter((action) => text(action, 'status') === 'proposed');
  const id = text(run, 'id');
  if (ctx.json) ctx.out(json(run));
  else ctx.out(describeRun(run, target, false));
  const next = `syntra runs show ${short(id)} --target "${target.name}"`;
  switch (status) {
    case 'previewed':
      if (proposed.length === 0) return EXIT.ok;
      ctx.note(`Waiting for review. See the plan with ${next}, then apply or cancel it.`);
      return EXIT.waiting;
    case 'blocked':
      ctx.note(`Blocked. See the plan with ${next}.`);
      return EXIT.waiting;
    case 'applied':
      return EXIT.ok;
    case 'partially_applied':
      ctx.note(`Partly applied. See what is left with ${next}.`);
      return (field(run, 'heldActions') as unknown[] | undefined)?.length ? EXIT.waiting : EXIT.failed;
    default:
      return EXIT.failed;
  }
}

export const runsApplyCommand: Command = {
  words: ['runs', 'apply'],
  summary: 'Apply a provisioning run that is waiting for review',
  usage: '<run-id> --target <id|name> [--yes] [--confirm] [--maintenance-reason <text>] [--json]',
  options: {
    ...TARGET_OPTION,
    yes: { type: 'boolean', short: 'y' },
    confirm: { type: 'boolean' },
    'maintenance-reason': { type: 'string' },
  },
  online: true,
  async run(ctx, values, [runArg]) {
    const client = ctx.client();
    const target = await resolveTarget(client, values.target as string | undefined);
    const runId = await resolveRun(client, target, runArg);
    const run = await readRun(client, target, runId);
    const status = text(run, 'status');
    if (!APPLIABLE.includes(status)) {
      throw new CliError(`Run ${short(runId)} is ${status}. Only a previewed or blocked run can be applied.`, EXIT.refused);
    }
    if (status === 'blocked' && run.requiresConfirmation !== true) {
      throw new CliError(
        `Run ${short(runId)} is blocked and cannot be confirmed: ${text(run, 'blockedReason')}. Fix the cause and run again.`,
        EXIT.refused,
      );
    }
    const actions = (field(run, 'actions') as Row[] | undefined) ?? [];
    const proposed = actions.filter((action) => text(action, 'status') === 'proposed');
    if (proposed.length === 0) throw new CliError(`Run ${short(runId)} has nothing left to apply.`, EXIT.refused);

    // The console's two ticks: a blocked run, or actions that need their own
    // confirmation (a rename, a re-enable outside the window).
    const blocked = run.requiresConfirmation === true;
    const needsConfirmation = blocked || proposed.some((action) => action.requiresConfirmation === true);
    ctx.note(describeRun(run, target, false).trimEnd());
    const question = blocked
      ? 'Apply this run despite the numbers above?'
      : needsConfirmation
        ? `Apply ${count(proposed.length, 'action', 'actions')}, including the actions that need confirmation?`
        : `Apply ${count(proposed.length, 'action', 'actions')} to "${target.name}"?`;
    const yes = values.yes === true;
    // Typed at the terminal, the confirmation is the console's tick. With
    // --yes it has to be asked for separately, with --confirm.
    if (yes && blocked && values.confirm !== true) {
      throw new CliError(`Run ${short(runId)} is blocked: ${text(run, 'blockedReason')}. Apply it with --confirm.`, EXIT.waiting);
    }
    await confirmTyped(ctx, question, short(runId), yes);
    const confirm = needsConfirmation && (!yes || values.confirm === true);
    if (yes && needsConfirmation && !confirm) {
      ctx.note('Actions that need confirmation are deferred. Add --confirm to apply them.');
    }

    const maintenanceReason = values['maintenance-reason'] as string | undefined;
    let result: Row;
    try {
      result = (await client.call('postTargetsByIdRunsByRunIdApply', {
        path: { id: target.id, runId },
        body: {
          ...(confirm ? { confirm: true } : {}),
          ...(maintenanceReason === undefined ? {} : { maintenanceOverrideReason: maintenanceReason }),
        },
      })) as Row;
    } catch (error) {
      if (error instanceof ApiError && error.kind === 'maintenance-window-closed' && error.problem.overrideAllowed === true) {
        throw new CliError(`${error.message} Leaver removals can go ahead with --maintenance-reason.`, error.code, error.verboseDetail);
      }
      throw error;
    }
    if (ctx.json) ctx.out(json(result));
    else ctx.out(describeApply(result, `Run ${short(runId)}`));
    if (num(result, 'inFlight') > 0 || num(result, 'failed') > 0 || num(result, 'refused') > 0) return EXIT.failed;
    if (num(result, 'deferred') > 0 || num(result, 'pendingRetry') > 0) return EXIT.waiting;
    return EXIT.ok;
  },
};

/** Every outcome of an apply, zeros included, as the console lists them. */
function describeApply(result: Row, subject: string): string {
  const lines = [
    `${subject} is now ${text(result, 'status')}.`,
    `  ${count(num(result, 'applied'), 'action', 'actions')} applied`,
    `  ${count(num(result, 'failed'), 'action', 'actions')} failed`,
    `  ${count(num(result, 'pendingRetry'), 'action', 'actions')} awaiting retry`,
    `  ${count(num(result, 'inFlight'), 'action', 'actions')} in flight, unconfirmed at the target`,
    `  ${count(num(result, 'deferred'), 'action', 'actions')} deferred, not confirmed`,
  ];
  if (result.refused !== undefined) lines.push(`  ${count(num(result, 'refused'), 'action', 'actions')} refused, never attempted`);
  return `${lines.join('\n')}\n`;
}

export const runsCancelCommand: Command = {
  words: ['runs', 'cancel'],
  summary: 'Cancel a provisioning run',
  usage: '<run-id> --target <id|name> [--yes] [--json]',
  options: { ...TARGET_OPTION, yes: { type: 'boolean', short: 'y' } },
  online: true,
  async run(ctx, values, [runArg]) {
    const client = ctx.client();
    const target = await resolveTarget(client, values.target as string | undefined);
    const runId = await resolveRun(client, target, runArg);
    const run = await readRun(client, target, runId);
    const status = text(run, 'status');
    if (!CANCELLABLE.includes(status) || run.cancelState === 'requested') {
      throw new CliError(
        run.cancelState === 'requested'
          ? `Run ${short(runId)} is already stopping.`
          : `Run ${short(runId)} is ${status}. It has already finished.`,
        EXIT.refused,
      );
    }
    const working = WORKING.includes(status);
    await confirmTyped(
      ctx,
      `Cancel this provisioning run? ${working ? 'Stops at the next checkpoint. Finished work stays.' : 'Cancels now. Nothing is applied.'}`,
      short(runId),
      values.yes === true,
    );
    const result = (await client.call('postTargetsByIdRunsByRunIdCancel', {
      path: { id: target.id, runId },
      body: {},
    })) as Row;
    return reportCancel(ctx, result, `Run ${short(runId)}`);
  },
};

export function reportCancel(ctx: Context, result: Row, subject: string): ExitCode {
  if (ctx.json) {
    ctx.out(json(result));
    return EXIT.ok;
  }
  const outcome = text(result, 'outcome');
  ctx.out(
    outcome === 'cancelled'
      ? `${subject} cancelled.\n`
      : `Cancellation requested. ${subject} stops at its next checkpoint.\n`,
  );
  return EXIT.ok;
}
