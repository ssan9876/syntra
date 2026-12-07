import { findOperation, isHeldChange, sessionOnlyError, type HeldChange } from '../client.js';
import type { Command } from '../context.js';
import { UsageError } from '../errors.js';
import { parseDuration } from '../follow.js';
import { json } from '../output.js';
import { DEFAULT_WAIT_MS, handleHeld } from './changes.js';

/**
 * Any administration API call, for what no other command covers:
 *
 *   syntra api GET /api/admin/roles
 *   syntra api PATCH /api/admin/roles/<id> --data @role.json --reason "CHG-123" --wait
 *
 * The answer is printed as JSON. A write Change control holds prints its
 * change request id and exits 4, or with `--wait` follows it to a decision.
 */

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export const apiCommand: Command = {
  words: ['api'],
  summary: 'Call any administration API operation and print the JSON answer',
  usage: '<method> <path> [--data <json>|@<file>] [--reason <text> [--wait [--timeout <15m>]]]',
  options: {
    data: { type: 'string' },
    reason: { type: 'string' },
    wait: { type: 'boolean' },
    timeout: { type: 'string' },
  },
  online: true,
  async run(ctx, values, [methodArg, pathArg]) {
    const method = (methodArg ?? '').toUpperCase();
    if (!METHODS.includes(method)) throw new UsageError(`Method must be one of ${METHODS.join(', ')}.`);
    if (pathArg === undefined || !pathArg.startsWith('/api/admin/')) {
      throw new UsageError('Path must start with /api/admin/, such as /api/admin/roles.');
    }
    const [path, search] = pathArg.split('?', 2) as [string, string | undefined];
    const operation = findOperation(method, path);
    if (operation === null) throw new UsageError(`${method} ${path} is not an operation of this API version.`);
    // Refused before anything is sent when the contract says no token may call it.
    if (!operation.tokenAllowed) throw sessionOnlyError(operation);
    if (values.wait === true && values.reason === undefined) {
      throw new UsageError('--wait follows a held change, and a held change needs --reason.');
    }

    let body: unknown;
    if (typeof values.data === 'string') {
      const raw = values.data.startsWith('@') ? ctx.io.readFile(values.data.slice(1)) : values.data;
      try {
        body = JSON.parse(raw);
      } catch {
        throw new UsageError('--data is not valid JSON.');
      }
    }
    const query = Object.fromEntries(new URLSearchParams(search ?? ''));
    const client = ctx.client();
    const result = await client.request(method, path, {
      query,
      ...(body === undefined ? {} : { body }),
      ...(typeof values.reason === 'string' ? { reason: values.reason } : {}),
    });
    if (isHeldChange(result)) {
      return handleHeld(ctx, client, result.body as HeldChange, {
        wait: values.wait === true,
        timeoutMs: parseDuration(values.timeout as string | undefined, DEFAULT_WAIT_MS),
      });
    }
    if (result.body !== null) ctx.out(typeof result.body === 'string' ? `${result.body}\n` : json(result.body));
  },
};
