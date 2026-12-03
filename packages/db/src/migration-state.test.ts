import { describe, expect, it } from 'vitest';
import { classifyMigrations, migrationState, type MigrationRow } from './migration-state.js';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 2, 9, minute));
const row = (name: string, started: number, outcome: 'finished' | 'rolled_back' | 'running'): MigrationRow => ({
  migration_name: name,
  started_at: at(started),
  finished_at: outcome === 'finished' ? at(started + 1) : null,
  rolled_back_at: outcome === 'rolled_back' ? at(started + 2) : null,
});

describe('classifyMigrations', () => {
  it('counts a migration recovered after a rollback as applied, not failed', () => {
    // `migrate resolve --rolled-back`, then `migrate deploy`: two rows, one name.
    const state = classifyMigrations([row('a', 0, 'finished'), row('b', 1, 'rolled_back'), row('b', 5, 'finished')], [
      'a',
      'b',
    ]);
    expect(state).toEqual({ ok: true, applied: 2, pending: [], failed: [], unknown: [] });
  });

  it('reads the rows in any order', () => {
    const state = classifyMigrations([row('b', 5, 'finished'), row('b', 1, 'rolled_back')], ['b']);
    expect(state.failed).toEqual([]);
  });

  it('still fails a migration whose latest attempt failed or never finished', () => {
    const state = classifyMigrations(
      [row('a', 0, 'finished'), row('b', 1, 'rolled_back'), row('c', 2, 'finished'), row('c', 6, 'running')],
      ['a', 'b', 'c'],
    );
    expect(state).toMatchObject({ ok: false, failed: ['b', 'c'], pending: ['b', 'c'], applied: 1 });
  });

  it('reports pending and unknown names', () => {
    const state = classifyMigrations([row('a', 0, 'finished'), row('z', 1, 'finished')], ['a', 'b']);
    expect(state).toEqual({ ok: false, applied: 2, pending: ['b'], failed: [], unknown: ['z'] });
  });
});

describe('migrationState', () => {
  it('reads a fully migrated test database as ok', async () => {
    expect(await migrationState()).toMatchObject({ ok: true, failed: [], pending: [] });
  });
});
