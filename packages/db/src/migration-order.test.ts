import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  KNOWN_MIGRATIONS,
  MIGRATION_NAME_FLOOR,
  migrationListProblems,
  migrationsBelowFloor,
} from './migration-order.js';

const migrationsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../prisma/migrations');

const directories = (): string[] =>
  readdirSync(migrationsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

describe('migration naming order', () => {
  /**
   * The hazard, stated once.
   *
   * Six migrations are hand-named with dates AHEAD of the real clock
   * (20260825.. through 20260830..), and the lab has applied them. A new
   * migration generated today gets a real timestamp -- 20260824.. -- which
   * sorts BEFORE them, while being diffed against a shadow database that
   * holds the full end state including their columns.
   *
   * `prisma migrate deploy` replays in NAME order on a fresh database, so
   * such a migration runs before the state it was written against exists.
   * `migrationState()` compares name SETS, not order, so nothing else in
   * this codebase can see the difference.
   */
  it('has no migration at or below the floor that is not grandfathered', () => {
    expect(migrationsBelowFloor(directories(), MIGRATION_NAME_FLOOR)).toEqual([]);
  });

  it('flags a newly generated real-timestamp migration', () => {
    expect(
      migrationsBelowFloor([...directories(), '20260824235959_add_a_column'], MIGRATION_NAME_FLOOR),
    ).toEqual(['20260824235959_add_a_column']);
  });

  it('accepts one named above the floor', () => {
    expect(
      migrationsBelowFloor([...directories(), '20260929000000_add_a_column'], MIGRATION_NAME_FLOOR),
    ).toEqual([]);
  });

  /**
   * The list must describe the tree it ships with, or the check silently
   * stops covering whatever drifted out of it.
   */
  it('lists exactly the migrations that exist', () => {
    expect([...KNOWN_MIGRATIONS].sort()).toEqual(directories());
  });

  /**
   * Compared as written, not sorted: a migration appended to the end of the
   * list with a name older than the entries above it is the one `migrate
   * deploy` would replay before them.
   */
  it('lists them in name order, newest last', () => {
    expect(migrationListProblems(KNOWN_MIGRATIONS)).toEqual([]);
    expect(KNOWN_MIGRATIONS.at(-1)).toBe(directories().at(-1));
  });

  it('flags a migration appended out of order', () => {
    const last = KNOWN_MIGRATIONS.at(-1)!;
    expect(migrationListProblems([...KNOWN_MIGRATIONS, '20261101000000_late_branch'])).toEqual([
      `20261101000000_late_branch: sorts before ${last}, listed above it`,
    ]);
  });

  it('accepts migrations appended in order', () => {
    expect(
      migrationListProblems([
        ...KNOWN_MIGRATIONS,
        '29991231100000_first',
        '29991231200000_second',
        '29991231300000_third',
      ]),
    ).toEqual([]);
  });

  it('flags a duplicate and a malformed name', () => {
    expect(
      migrationListProblems(['20261202100000_a', '20261202100000_a', '20261202200000 Bad']),
    ).toEqual([
      '20261202100000_a: listed twice',
      '20261202200000 Bad: not <timestamp>_<name>',
    ]);
  });
});
