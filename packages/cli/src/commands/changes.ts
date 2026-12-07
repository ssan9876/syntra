import { heldError, type ApiClient, type ChangeRequest, type HeldChange } from '../client.js';
import type { Command, Context } from '../context.js';
import { CliError, EXIT, UsageError, type ExitCode } from '../errors.js';
import { formatDuration, parseDuration } from '../follow.js';
import { json } from '../output.js';
import { isUuid } from '../resolve.js';
import { printRows } from './lists.js';

/**
 * Held changes (Change control): a write the tenant holds for a second
 * administrator answers 202 with a change request. Nothing has changed until
 * somebody else approves it in the console; a token can only follow it.
 */

const STATUSES = ['pending', 'applied', 'rejected', 'withdrawn', 'expired', 'invalidated'] as const;

/** Change requests are read every 5 seconds while waiting. */
const POLL_MS = 5000;
export const DEFAULT_WAIT_MS = 15 * 60_000;

/**
 * Follows a change request until someone decides it, or `timeoutMs` passes.
 * Applied is exit 0; rejected, withdrawn, expired or invalidated is exit 1;
 * still pending at the timeout is exit 4.
 */
export async function waitForChange(ctx: Context, client: ApiClient, id: string, timeoutMs: number): Promise<ExitCode> {
  const deadline = ctx.io.now().getTime() + timeoutMs;
  ctx.note(`Waiting for change request ${id} to be decided…`);
  for (;;) {
    const request = await client.changeRequest(id);
    if (request.status !== 'pending') return reportDecided(ctx, request);
    if (ctx.io.now().getTime() >= deadline) {
      if (ctx.json) ctx.out(json(request));
      throw new CliError(
        `Change request ${id} is still waiting for approval after ${formatDuration(timeoutMs)}. It expires ${request.expiresAt}.`,
        EXIT.waiting,
      );
    }
    await ctx.io.sleep(POLL_MS);
  }
}

function reportDecided(ctx: Context, request: ChangeRequest): ExitCode {
  if (ctx.json) ctx.out(json(request));
  if (request.status === 'applied') {
    if (!ctx.json) {
      ctx.out(`Change request ${request.id} applied${request.objectId ? `: ${request.objectId}` : ''}.\n`);
    }
    return EXIT.ok;
  }
  throw new CliError(
    `Change request ${request.id} was ${request.status}${request.closedReason ? `: ${request.closedReason}` : ''}. Nothing was changed.`,
    EXIT.failed,
  );
}

/**
 * A write answered 202 by Change control: print the change request id and
 * either follow it (`--wait`) or stop with exit 4.
 */
export async function handleHeld(
  ctx: Context,
  client: ApiClient,
  held: HeldChange,
  options: { wait: boolean; timeoutMs: number },
): Promise<ExitCode> {
  if (!options.wait) {
    if (ctx.json) ctx.out(json(held));
    throw heldError(held, false);
  }
  ctx.note(`Held for approval: change request ${held.changeRequestId}.`);
  return waitForChange(ctx, client, held.changeRequestId, options.timeoutMs);
}

function requireChangeId(value: string | undefined): string {
  if (value === undefined) throw new UsageError('Missing the change request id.');
  if (!isUuid(value)) throw new UsageError(`"${value}" is not a change request id. Use the full id.`);
  return value.toLowerCase();
}

export const changesListCommand: Command = {
  words: ['change-requests', 'list'],
  summary: 'List the held changes you requested',
  usage: `[--status ${STATUSES.join('|')}] [--json]`,
  options: { status: { type: 'string' } },
  online: true,
  async run(ctx, values) {
    const status = values.status as string | undefined;
    if (status !== undefined && !(STATUSES as readonly string[]).includes(status)) {
      throw new UsageError(`--status must be one of ${STATUSES.join(', ')}, not "${status}".`);
    }
    const body = await ctx
      .client()
      .call('getChangeRequests', status === undefined ? {} : { query: { status: status as (typeof STATUSES)[number] } });
    printRows(
      ctx,
      body.requests,
      [
        { header: 'Id', value: (row) => row.id },
        { header: 'Status', value: (row) => row.status },
        { header: 'Class', value: (row) => row.changeClass },
        { header: 'Summary', value: (row) => row.summary, max: 60 },
        { header: 'Requested', value: (row) => row.requestedAt },
        { header: 'Expires', value: (row) => row.expiresAt },
      ],
      'No change requests yet.',
    );
  },
};

export const changesShowCommand: Command = {
  words: ['change-requests', 'show'],
  summary: 'Show a held change you requested',
  usage: '<id> [--json]',
  online: true,
  async run(ctx, _values, [idArg]) {
    const request = await ctx.client().changeRequest(requireChangeId(idArg));
    if (ctx.json) {
      ctx.out(json(request));
      return;
    }
    const facts: [string, string][] = [
      ['Id', request.id],
      ['Status', request.status],
      ['Class', request.changeClass],
      ['Summary', request.summary],
      ['Requested', request.requestedAt],
      ['Expires', request.expiresAt],
    ];
    if (request.decidedAt) facts.push(['Decided', request.decidedAt]);
    if (request.closedReason) facts.push(['Reason', request.closedReason]);
    if (request.objectId) facts.push(['Object', request.objectId]);
    ctx.out(`${facts.map(([label, value]) => `${label.padEnd(9)}  ${value}`).join('\n')}\n`);
    return request.status === 'pending' ? EXIT.waiting : request.status === 'applied' ? EXIT.ok : EXIT.failed;
  },
};

export const changesWaitCommand: Command = {
  words: ['change-requests', 'wait'],
  summary: 'Wait until a held change is approved or closed',
  usage: `<id> [--timeout <${formatDuration(DEFAULT_WAIT_MS)}>] [--json]`,
  options: { timeout: { type: 'string' } },
  online: true,
  async run(ctx, values, [idArg]) {
    const id = requireChangeId(idArg);
    return waitForChange(ctx, ctx.client(), id, parseDuration(values.timeout as string | undefined, DEFAULT_WAIT_MS));
  },
};
