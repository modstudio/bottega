import { Database } from 'bun:sqlite'
import { beforeAll, expect, test } from 'bun:test'
import { DB_PATH } from '../orchestrator/src/database/db.ts'
import { applyMigrations } from '../orchestrator/src/database/migrations.ts'
import { setMachineValue } from '../shared/machine-config.ts'
import { cliWriteGatePort } from './write-gate-adapter.ts'

beforeAll(() => {
  setMachineValue('machine.id', '01990000-0000-7000-8000-0000000000aa')
  const database = new Database(DB_PATH, { create: true })
  try {
    database.exec('PRAGMA foreign_keys = ON;')
    applyMigrations(database)
  } finally {
    database.close()
  }
})

// Runs first: a hub command registers no store hooks, and any later call would register them for it.
test('the prose setting is answered in a process that has not opened the store', () => {
  expect(cliWriteGatePort.prose().enabled).toBeTrue()
})

// Counting is best-effort and swallows its own errors, so only the stored row shows it works.
test('a refusal is counted as a contention row', () => {
  cliWriteGatePort.recordRefusal('note.text-shape')
  const database = new Database(DB_PATH)
  try {
    const rows = database
      .query("SELECT resource_key FROM contention WHERE event_kind = 'refusal'")
      .all() as { resource_key: string }[]
    expect(rows.map((row) => row.resource_key)).toContain('write-gate:note.text-shape')
  } finally {
    database.close()
  }
})
