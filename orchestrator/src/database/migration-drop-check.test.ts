import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countMigrationDrops, liveRowsRefusal } from './migration-drop-check.ts'
import type { MigrationDrop } from './migration-drop-decision.ts'
import { applyMigrations, applyMigrationsBefore, readUserVersion } from './migrations.ts'

function drop(target: string, live: string): MigrationDrop {
  return { target, live, clearedBy: { kind: 'edit', text: `Drain ${target}` } }
}

function snapshot(d: Database) {
  return {
    schema: d.query('SELECT * FROM sqlite_master ORDER BY name').all(),
    rows: d.query('SELECT * FROM jobs ORDER BY id').all(),
    journal: d.query('SELECT * FROM orch_migrations ORDER BY id').all(),
    version: readUserVersion(d),
  }
}

test('a drop refusal rolls back earlier statements, reports other pending drops, and applies once drained', () => {
  const folder = mkdtempSync(join(tmpdir(), 'drop-range-'))
  using d = new Database(':memory:')
  try {
    mkdirSync(join(folder, 'meta'))
    const fixtures = [
      { tag: 'baseline', sql: 'CREATE TABLE jobs(id INTEGER, payload TEXT);' },
      { tag: 'add_state', sql: 'ALTER TABLE jobs ADD COLUMN ready INTEGER DEFAULT 1;' },
      {
        tag: 'drop_payload',
        sql: 'ALTER TABLE jobs DROP COLUMN payload;',
        drops: [
          drop('jobs.payload', 'SELECT count(*) FROM jobs WHERE ready = 1 AND payload IS NOT NULL'),
        ],
      },
      {
        tag: 'drop_jobs',
        sql: 'DROP TABLE jobs;',
        drops: [drop('jobs', 'SELECT count(*) FROM jobs')],
      },
    ].map(({ sql, ...entry }, idx) => {
      writeFileSync(join(folder, `${entry.tag}.sql`), sql)
      return { ...entry, idx, when: idx + 1 }
    })
    writeFileSync(join(folder, 'meta', '_journal.json'), JSON.stringify({ entries: fixtures }))
    applyMigrationsBefore(d, 'add_state', folder)
    d.exec("INSERT INTO jobs VALUES (1, 'live')")
    const before = snapshot(d)
    expect(countMigrationDrops(d, fixtures.slice(2)).map((result) => result.state)).toEqual([
      'undecided',
      'blocked',
    ])
    expect(() => applyMigrations(d, folder)).toThrow(
      /jobs\.payload: 1 live rows[\s\S]*jobs: 1 live rows[\s\S]*migration\.live-rows/,
    )
    expect(snapshot(d)).toEqual(before)
    d.exec('DELETE FROM jobs')
    expect(applyMigrations(d, folder)).toEqual(['add_state', 'drop_payload', 'drop_jobs'])
    expect(d.query("SELECT name FROM sqlite_master WHERE name='jobs'").all()).toEqual([])
    expect(readUserVersion(d)).toBe(fixtures.length)
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('malformed counts stay undecided and cannot mutate the store', () => {
  using d = new Database(':memory:')
  d.exec('CREATE TABLE jobs(id INTEGER); INSERT INTO jobs VALUES (1)')
  const schema = d.query('SELECT * FROM sqlite_master').all()
  const sql = [
    'SELECT null',
    'SELECT -1',
    "SELECT '1'",
    'SELECT 1.5',
    'SELECT 1, 2',
    'SELECT id FROM jobs WHERE 0',
    'SELECT 1 UNION ALL SELECT 2',
    'SELECT 0; DELETE FROM jobs',
    'DELETE FROM jobs RETURNING id',
    'WITH doomed AS (SELECT 1) DELETE FROM jobs RETURNING id',
    'SELECT x FROM absent',
  ]
  const entries = [{ tag: 'probe', idx: 0, when: 1, drops: sql.map((live) => drop('jobs', live)) }]
  expect(countMigrationDrops(d, entries).map((item) => item.state)).toEqual(
    sql.map(() => 'undecided'),
  )
  const cte = {
    ...entries[0]!,
    drops: [drop('jobs', 'WITH source AS (SELECT id FROM jobs) SELECT count(*) FROM source')],
  }
  expect(countMigrationDrops(d, [cte])[0]).toMatchObject({ state: 'blocked', count: 1 })
  expect(d.query('SELECT * FROM sqlite_master').all()).toEqual(schema)
  expect(d.query('SELECT * FROM jobs').all()).toEqual([{ id: 1 }])
  expect(readUserVersion(d)).toBe(0)
})

test('the refusal offers an override only when one could clear it', () => {
  const blocked = {
    migration: 'a',
    target: 'jobs',
    state: 'blocked' as const,
    count: 2,
    remedy: { kind: 'edit' as const, text: 'Drain' },
  }
  expect(liveRowsRefusal([blocked], true).message).toContain('--override migration.live-rows')
  expect(liveRowsRefusal([blocked], false).message).not.toContain('--override')
})
