import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DB_PATH, db } from './db.ts'
import { MIGRATION_DROP_BLOCKED_EXIT, migrationDropDryRun } from './migration-drop-dry-run.ts'
import { migrationJournal, readUserVersion } from './migrations.ts'
import { stagedMigrationDropReport } from './release-update.ts'

test('the installed probe reports each pending count without changing the live store', () => {
  const folder = mkdtempSync(join(tmpdir(), 'drop-probe-'))
  const database = db()
  database.exec(
    'CREATE TABLE drop_probe_fixture(id INTEGER, payload TEXT); INSERT INTO drop_probe_fixture VALUES (1, NULL)',
  )
  try {
    const snapshot = () => ({
      schema: database.query('SELECT * FROM sqlite_master ORDER BY name').all(),
      rows: database.query('SELECT * FROM drop_probe_fixture').all(),
      applied: database.query('SELECT * FROM orch_migrations ORDER BY id').all(),
      version: readUserVersion(database),
    })
    const before = snapshot()
    const entries = migrationJournal()
    const remedy = { kind: 'edit' as const, text: 'Drain fixture' }
    const journal = join(folder, 'candidate.json')
    const migration = '0260_fixture'
    writeFileSync(
      journal,
      JSON.stringify({
        entries: [
          ...entries,
          {
            tag: migration,
            idx: entries.length,
            when: entries.at(-1)!.when + 1,
            compatibility: 'fenced',
            drops: [
              {
                target: 'drop_probe_fixture',
                live: 'SELECT count(*) FROM drop_probe_fixture',
                clearedBy: remedy,
              },
              {
                target: 'drop_probe_fixture.payload',
                live: 'SELECT count(payload) FROM drop_probe_fixture',
                clearedBy: remedy,
              },
            ],
          },
        ],
      }),
    )
    const lines: string[] = []
    const exitCode = migrationDropDryRun(
      { log: (line) => lines.push(line) },
      { journal, json: true },
      DB_PATH,
    )
    expect(exitCode).toBe(MIGRATION_DROP_BLOCKED_EXIT)
    const parsed = JSON.parse(lines[0]!)
    parsed.drops[0].futureField = 1
    expect(stagedMigrationDropReport({ exitCode, stdout: JSON.stringify(parsed) })).toEqual([
      { migration, target: 'drop_probe_fixture', state: 'blocked', count: 1, remedy },
      { migration, target: 'drop_probe_fixture.payload', state: 'clear', count: 0, remedy },
    ])
    expect(stagedMigrationDropReport({ exitCode: 1, stdout: lines[0]! })).toBeNull()
    expect(snapshot()).toEqual(before)
  } finally {
    database.exec('DROP TABLE drop_probe_fixture')
    rmSync(folder, { recursive: true, force: true })
  }
})
