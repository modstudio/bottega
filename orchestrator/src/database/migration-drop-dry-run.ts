// concern: migration drop dry run
/** Reports preflight counts against a read-only view of the orchestrator store. */

import { existsSync, readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { DB_PATH, openReadOnlyDatabase } from './db.ts'
import { validatedMigrationJournalEntries } from './migration-compatibility.ts'
import { countMigrationDrops, describeMigrationDrop } from './migration-drop-check.ts'
import type { MigrationDropResult } from './migration-drop-decision.ts'
import { migrationState, storeJournalPosition } from './migrations.ts'

export const MIGRATION_DROP_BLOCKED_EXIT = 76
export const MIGRATION_DROP_UNDECIDED_EXIT = 77

export function migrationDropDryRun(
  presentation: { log(value: string): void },
  options: { journal?: string; json?: boolean },
  path = DB_PATH,
): number {
  const alternative = options.journal
    ? validatedMigrationJournalEntries(JSON.parse(readFileSync(options.journal, 'utf8')).entries)
    : undefined
  if (!existsSync(path))
    throw new Error(
      `orchestrator store is missing at ${path}; run ${PLATFORM_SLUG} machine migrate to initialize it`,
    )
  const database = openReadOnlyDatabase(path)
  let drops: MigrationDropResult[]
  try {
    const state = migrationState(database)
    if (state.ahead)
      throw new Error(
        `orchestrator store is ahead at migration ${state.ahead}; update the running installation`,
      )
    if (alternative) {
      const position = storeJournalPosition(database, alternative)
      if (position.state === 'pending-not-found')
        throw new Error(
          `journal does not contain pending migration ${position.migration}; use a journal from a newer checkout`,
        )
      drops = countMigrationDrops(database, alternative.slice(position.index))
    } else drops = countMigrationDrops(database, state.pending)
  } finally {
    database.close()
  }
  if (options.json) presentation.log(JSON.stringify({ schemaVersion: 1, drops }))
  else {
    presentation.log('Orchestrator store only. The hub store is outside this dry run.')
    for (const drop of drops) presentation.log(describeMigrationDrop(drop))
  }
  if (drops.some((drop) => drop.state === 'blocked')) return MIGRATION_DROP_BLOCKED_EXIT
  return drops.some((drop) => drop.state === 'undecided') ? MIGRATION_DROP_UNDECIDED_EXIT : 0
}
