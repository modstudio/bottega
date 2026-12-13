#!/usr/bin/env bun
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SQL } from 'bun'
export {
  recordMigrationSetHash,
  recordMigrationSetHashFrom,
} from '../shared/record-migration-set.ts'
import { recordMigrationSetHashFrom } from '../shared/record-migration-set.ts'

if (import.meta.main) {
  if (process.argv.includes('--pending')) {
    const url = process.env.BOTTEGA_RECORD_MIGRATE_URL
    if (!url) throw new Error('BOTTEGA_RECORD_MIGRATE_URL is required to read pending migrations')
    const { pendingRecordMigrationNames } = await import(
      '../orchestrator/src/postgres/postgres-migrate.ts'
    )
    const sql = new SQL(url)
    try {
      process.stdout.write((await pendingRecordMigrationNames(sql)).join('\n'))
    } finally {
      await sql.close()
    }
  } else {
    const root = fileURLToPath(new URL('..', import.meta.url))
    console.log(recordMigrationSetHashFrom(join(root, 'shared', 'record', 'migrations')))
  }
}
