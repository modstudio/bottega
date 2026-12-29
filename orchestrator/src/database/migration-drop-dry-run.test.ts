import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DB_PATH, db } from './db.ts'
import { MIGRATION_DROP_BLOCKED_EXIT } from './migration-drop-decision.ts'
import { migrationDropDryRun } from './migration-drop-dry-run.ts'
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

test('a supplied journal is judged even when the store is ahead of the running binary', () => {
  const folder = mkdtempSync(join(tmpdir(), 'drop-ahead-'))
  const path = join(folder, 'store.db')
  const journal = join(folder, 'candidate.json')
  const live = { live: 'SELECT count(*) FROM work', clearedBy: { kind: 'edit', text: 'Drain' } }
  const entries = [
    { tag: '0000_known', idx: 0, when: 1 },
    { tag: '0001_newer_than_binary', idx: 1, when: 2 },
    { tag: '0002_drop', idx: 2, when: 3, drops: [{ target: 'work', ...live }] },
  ]
  try {
    using store = new Database(path)
    store.exec(`CREATE TABLE orch_migrations (id INTEGER, hash TEXT, created_at INTEGER, version TEXT);
      INSERT INTO orch_migrations VALUES (1, 'a', 1, '0000_known'), (2, 'b', 2, '0001_newer_than_binary');
      CREATE TABLE work (id INTEGER); INSERT INTO work VALUES (1), (2);`)
    const run = (supplied: unknown[]) => {
      writeFileSync(journal, JSON.stringify({ entries: supplied }))
      const lines: string[] = []
      const exit = migrationDropDryRun({ log: (line) => lines.push(line) }, { journal }, path)
      return { exit, report: lines.join('\n') }
    }
    const result = run(entries)
    expect(result.exit).toBe(MIGRATION_DROP_BLOCKED_EXIT)
    expect(result.report).toContain('0002_drop work: 2 live rows')
    expect(() => run(entries.slice(0, 1))).toThrow(
      'does not contain applied migration 0001_newer_than_binary',
    )
    const sameTime = [entries[0]!, { ...entries[2]!, idx: 1, when: 2 }, { ...entries[1]!, idx: 2 }]
    expect(run(sameTime).report).toContain('0002_drop work: 2 live rows')
    const divergent = entries.with(1, { ...entries[1]!, tag: '0001_other_branch' })
    expect(() => run(divergent)).toThrow('does not contain applied migration')
    expect(() => migrationDropDryRun({ log: () => {} }, {}, path)).toThrow('store ahead')
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
