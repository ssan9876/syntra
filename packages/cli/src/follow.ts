import { UsageError } from './errors.js';

/** `90s`, `10m`, `1h`, or a bare number of seconds. */
export function parseDuration(value: string | undefined, fallbackMs: number, flag = '--timeout'): number {
  if (value === undefined) return fallbackMs;
  const match = /^(\d+)(s|m|h)?$/.exec(value.trim());
  if (!match) throw new UsageError(`${flag} must be a duration such as 90s, 10m or 1h, not "${value}".`);
  const unit = match[2] === 'h' ? 3_600_000 : match[2] === 'm' ? 60_000 : 1000;
  return Number(match[1]) * unit;
}

export function formatDuration(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

/**
 * A run id from the full id or its first characters, as the console and the
 * runs list show it (`0e514d5c`), among the ids the caller can list.
 */
export function matchId(value: string, candidates: readonly string[], noun: string): string {
  const needle = value.trim().toLowerCase();
  if (needle.length < 4) throw new UsageError(`"${value}" is too short for a ${noun} id. Give at least 4 characters.`);
  const matches = candidates.filter((id) => id.toLowerCase().startsWith(needle));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new UsageError(`${matches.length} ${noun}s start with "${value}". Give more of the id.`);
  return needle;
}
