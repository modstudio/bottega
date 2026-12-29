// concern: migration drop dry run
/** Reports preflight counts against a read-only view of the orchestrator store. */

import type { Database } from 'bun:sqlite'
import { existsSync, readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { runningInstallationKind } from '../../../shared/install-root.ts'
import { storeAheadMigrationRefusal } from '../../../shared/store-ahead-remedy.ts'
import { pendingInJournal } from './applied-migration-compatibilities.ts'
import { DB_PATH, openReadOnlyDatabase } from './db.ts'
import {
  type MigrationJournalEntry,
  validatedMigrationJournalEntries,
} from './migration-compatibility.ts'
import { countMigrationDrops, describeMigrationDrop } from './migration-drop-check.ts'
import {
  MIGRATION_DROP_REPORT_VERSION,
  type MigrationDropResult,
  migrationDropExitCode,
} from './migration-drop-decision.ts'
import { migrationState } from './migrations.ts'

function runningPending(database: Database): MigrationJournalEntry[] {
  const { ahead, pending } = migrationState(database)
  if (ahead)
    throw new Error(
      storeAheadMigrationRefusal(ahead, runningInstallationKind(import.meta.dir, process.env)),
    )
  return pending
}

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
    drops = countMigrationDrops(
      database,
      alternative ? pendingInJournal(database, alternative) : runningPending(database),
    )
  } finally {
    database.close()
  }
  if (options.json)
    presentation.log(JSON.stringify({ schemaVersion: MIGRATION_DROP_REPORT_VERSION, drops }))
  else {
    presentation.log('Orchestrator store only. The hub store is outside this dry run.')
    for (const drop of drops) presentation.log(describeMigrationDrop(drop))
  }
  return migrationDropExitCode(drops)
}
