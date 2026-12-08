import type { Command } from '../context.js';
import { UsageError } from '../errors.js';
import { parseDuration } from '../follow.js';
import { json, shortDate } from '../output.js';
import { resolveTarget } from '../resolve.js';

/**
 * Stop writes: the per-target emergency stop. While it is on no connector
 * write reaches the target; reads and previews go on. Lifting it needs a
 * second administrator (`four-eyes-required`, exit 4, for the one who set it).
 */

const MAX_STOP_MS = 30 * 86_400_000;

function requireReason(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new UsageError('--reason is required: why writes stop or resume.');
  return value.trim();
}

/** `--until` as a time (`2026-12-08T09:00Z`) or a duration from now (`4h`). */
function untilOf(value: string | undefined, now: Date): string | null {
  if (value === undefined) return null;
  const at = /^\d+[smh]?$/.test(value.trim())
    ? new Date(now.getTime() + parseDuration(value, 0, '--until'))
    : new Date(value);
  if (Number.isNaN(at.getTime())) throw new UsageError(`--until must be a time such as 2026-12-08T09:00Z or a duration such as 4h, not "${value}".`);
  if (at.getTime() <= now.getTime()) throw new UsageError('--until must be in the future.');
  if (at.getTime() > now.getTime() + MAX_STOP_MS) throw new UsageError('--until can be at most 30 days away.');
  return at.toISOString();
}

export const writesStopCommand: Command = {
  words: ['writes', 'stop'],
  summary: 'Stop all writes to a target system (emergency stop)',
  usage: '--target <id|name> --reason <text> [--until <time|duration>] [--json]',
  options: { target: { type: 'string' }, reason: { type: 'string' }, until: { type: 'string' } },
  online: true,
  async run(ctx, values) {
    const reason = requireReason(values.reason);
    const expiresAt = untilOf(values.until as string | undefined, ctx.io.now());
    const client = ctx.client();
    const target = await resolveTarget(client, values.target as string | undefined);
    const result = await client.call('postTargetsByIdExternalWriteStop', {
      path: { id: target.id },
      body: { reason, expiresAt },
    });
    if (ctx.json) ctx.out(json(result));
    else ctx.out(`Writes to target "${target.name}" stopped${expiresAt ? ` until ${shortDate(expiresAt)} UTC` : ''}.\n`);
  },
};

export const writesResumeCommand: Command = {
  words: ['writes', 'resume'],
  summary: 'Resume writes to a target system; needs a second administrator',
  usage: '--target <id|name> --reason <text> [--json]',
  options: { target: { type: 'string' }, reason: { type: 'string' } },
  online: true,
  async run(ctx, values) {
    const reason = requireReason(values.reason);
    const client = ctx.client();
    const target = await resolveTarget(client, values.target as string | undefined);
    const result = await client.call('postTargetsByIdExternalWriteResume', { path: { id: target.id }, body: { reason } });
    if (ctx.json) ctx.out(json(result));
    else ctx.out(`Writes to target "${target.name}" resumed.\n`);
  },
};
