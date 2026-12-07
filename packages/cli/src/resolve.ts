import type { ApiClient } from './client.js';
import { CliError, EXIT, UsageError } from './errors.js';
import { rowsOf } from './commands/lists.js';
import { text } from './output.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: string) => UUID.test(value);

export interface Named {
  id: string;
  name: string;
}

/**
 * A target or source the user named by id or by name. A name is matched
 * exactly, then case-insensitively; two matches are refused rather than
 * guessed between.
 */
async function resolveNamed(
  client: ApiClient,
  kind: 'Target' | 'Source',
  flag: string,
  value: string | undefined,
): Promise<Named> {
  if (value === undefined || value.trim() === '') throw new UsageError(`${flag} is required: a ${kind.toLowerCase()} id or name.`);
  const rows =
    kind === 'Target'
      ? rowsOf(await client.call('getTargets'), 'targets', 'getTargets')
      : rowsOf(await client.call('getSources'), 'sources', 'getSources');
  const all = rows.map((row) => ({ id: text(row, 'id'), name: text(row, 'name') }));
  if (isUuid(value)) {
    const byId = all.find((row) => row.id.toLowerCase() === value.toLowerCase());
    if (!byId) throw new CliError(`${kind} ${value} not found.`, EXIT.refused);
    return byId;
  }
  const exact = all.filter((row) => row.name === value);
  const matches = exact.length > 0 ? exact : all.filter((row) => row.name.toLowerCase() === value.toLowerCase());
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) throw new CliError(`${kind} "${value}" not found.`, EXIT.refused);
  throw new UsageError(`${matches.length} ${kind.toLowerCase()}s are named "${value}". Pass the id instead.`);
}

export const resolveTarget = (client: ApiClient, value: string | undefined) =>
  resolveNamed(client, 'Target', '--target', value);

export const resolveSource = (client: ApiClient, value: string | undefined) =>
  resolveNamed(client, 'Source', '--source', value);

/** A run id the user typed: the full uuid, as the console's URL shows it. */
export function requireRunId(value: string | undefined, what = 'run id'): string {
  if (value === undefined) throw new UsageError(`Missing the ${what}.`);
  if (!isUuid(value)) throw new UsageError(`"${value}" is not a ${what}. Use the full id from the runs list.`);
  return value.toLowerCase();
}
