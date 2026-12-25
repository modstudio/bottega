// concern: record migration service
/** Migrates one record folder, confirms its shipped set, and backfills built-ins. */

import { readMachineValue } from '../../../shared/machine-config.ts'
import { redactConnectionPasswords } from '../connection-password-redaction.ts'
import {
  appliedRecordMigrationCount,
  migratePostgresFolder,
  postgresMigrationsFolder,
  recordMigrationCount,
} from '../postgres/postgres-migrate.ts'
import { ensureAllSpaceBuiltIns } from './record-space-built-ins.ts'
import { recordTunnelFailure } from './record-tunnel-error.ts'

type MigrationPresentation = { log(value: string): void }

export type RecordMigrateDependencies = {
  appliedMigrationCount: typeof appliedRecordMigrationCount
  migrateFolder: typeof migratePostgresFolder
  migrationCount: typeof recordMigrationCount
  ensureBuiltIns: typeof ensureAllSpaceBuiltIns
}

const recordMigrateDependencies: RecordMigrateDependencies = {
  appliedMigrationCount: appliedRecordMigrationCount,
  migrateFolder: migratePostgresFolder,
  migrationCount: recordMigrationCount,
  ensureBuiltIns: ensureAllSpaceBuiltIns,
}

export async function recordMigrateService(
  url: string,
  presentation: MigrationPresentation,
  migrationsFolder = postgresMigrationsFolder(),
  dependencies: RecordMigrateDependencies = recordMigrateDependencies,
): Promise<void> {
  let before: number
  let after: number
  try {
    before = await dependencies.appliedMigrationCount(url)
    await dependencies.migrateFolder(url, (line) => presentation.log(line), migrationsFolder)
    after = await dependencies.appliedMigrationCount(url)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const redacted = redactConnectionPasswords(message, [url])
    throw new Error(
      recordTunnelFailure(
        redacted,
        {
          tunnelApp: readMachineValue('record.tunnel_app'),
          requiresTunnel: true,
        },
        process.platform,
      ),
    )
  }
  const shipped = dependencies.migrationCount(migrationsFolder)
  presentation.log(`record migrations applied before ${before}; after ${after}; shipped ${shipped}`)
  if (after !== shipped) {
    throw new Error(
      `record migration confirmation failed: applied ${after}; shipped ${shipped}; resolve the schema mismatch before deploying`,
    )
  }
  const builtIns = await dependencies.ensureBuiltIns(url)
  presentation.log(
    `space built-ins inserted ${builtIns.inserted}; already present ${builtIns.alreadyPresent}`,
  )
}
