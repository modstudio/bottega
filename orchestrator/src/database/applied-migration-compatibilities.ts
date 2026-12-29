// concern: applied migrations
/** Reads the migrations a store records as applied, without consulting this process's journal. */
import type { Database } from 'bun:sqlite'
import type { MigrationJournalEntry } from './migration-compatibility.ts'

export const MIGRATIONS_TABLE = 'orch_migrations'

export function hasMigrationCompatibilityColumn(d: Database): boolean {
  return Boolean(
    d
      .query(`SELECT 1 FROM pragma_table_info(?) WHERE name = 'compatibility'`)
      .get(MIGRATIONS_TABLE),
  )
}

function migrationsTableExists(d: Database): boolean {
  return Boolean(
    d.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(MIGRATIONS_TABLE),
  )
}

export function appliedMigrationCompatibilities(d: Database): Array<string | null> {
  if (!migrationsTableExists(d)) return []
  if (!hasMigrationCompatibilityColumn(d)) return []
  return d
    .query(`SELECT compatibility FROM ${MIGRATIONS_TABLE} ORDER BY id`)
    .all()
    .map((row) => (row as { compatibility: string | null }).compatibility)
}

type AppliedMigration = { hash: string; created_at: number; version: string | null }

export function appliedMigrations(d: Database): AppliedMigration[] {
  return d
    .query<AppliedMigration, []>(
      'SELECT hash, created_at, version FROM orch_migrations ORDER BY created_at',
    )
    .all()
}

/**
 * The entries of another checkout's journal this store has not applied. Its SQL may not be on
 * this machine, so a migration is matched by journal time and tag instead of hash. It refuses a
 * journal that lacks a migration this store already applied.
 */
export function pendingInJournal(
  d: Database,
  journal: readonly MigrationJournalEntry[],
): MigrationJournalEntry[] {
  if (!migrationsTableExists(d)) return [...journal]
  const applied = appliedMigrations(d)
  const known = new Map(journal.map((entry) => [entry.when, entry.tag]))
  const unknown = applied.find((row) => {
    const tag = known.get(Number(row.created_at))
    return tag === undefined || (row.version !== null && row.version !== tag)
  })
  if (unknown)
    throw new Error(
      `journal does not contain applied migration ${unknown.version ?? unknown.created_at}; use a journal from a newer checkout`,
    )
  const done = new Set(applied.map((row) => Number(row.created_at)))
  return journal.filter((entry) => !done.has(entry.when))
}
