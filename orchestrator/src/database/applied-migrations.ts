// concern: applied migrations
/** Reads which migrations a store records as applied, and places a journal against them. Knows the bookkeeping rows; must not know any journal's location or SQL. */
import type { Database } from 'bun:sqlite'
import type { MigrationJournalEntry } from './migration-compatibility.ts'

type AppliedMigration = { hash: string; created_at: number; version: string | null }

/** The store's applied migrations in journal order; none when the store has never migrated. */
export function appliedMigrations(d: Database): AppliedMigration[] {
  const table = d
    .query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='orch_migrations'")
    .get()
  if (!table) return []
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
  const applied = appliedMigrations(d)
  const matches = (row: AppliedMigration, entry: MigrationJournalEntry): boolean =>
    Number(row.created_at) === entry.when && (row.version === null || row.version === entry.tag)
  const unknown = applied.find((row) => !journal.some((entry) => matches(row, entry)))
  if (unknown)
    throw new Error(
      `journal does not contain applied migration ${unknown.version ?? unknown.created_at}; use a journal from a newer checkout`,
    )
  return journal.filter((entry) => !applied.some((row) => matches(row, entry)))
}
