import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations, MIGRATIONS_FOLDER } from './migrations.ts'
import { fixtureProjectRecordId, migrationBoundaryTestDatabase } from './test-database.fixture.ts'

const MIGRATION = '0258_drop_timed_worktree_holds'

test('dropping the three timed hold columns preserves a run that had a hold', () => {
  const database = migrationBoundaryTestDatabase(MIGRATION)
  try {
    const source = readFileSync(join(MIGRATIONS_FOLDER, `${MIGRATION}.sql`), 'utf8')
    const columns = Array.from(source.matchAll(/DROP COLUMN (\w+);/g), ([, column]) => column)
    expect(columns).toHaveLength(3)
    const run = newRecordId()
    database
      .query(
        `INSERT INTO run
           (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,
            project_record_id,${columns.join(',')})
         VALUES (?,1,'2026-10-21','codex','implement','sha',1,'prompt','ok',?,1,'2099-01-01','inspection')`,
      )
      .run(run, fixtureProjectRecordId(database))

    expect(applyMigrations(database)).toContain(MIGRATION)

    const remaining = database
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('run')")
      .all()
    expect(remaining.filter(({ name }) => columns.includes(name))).toEqual([])
    expect(database.query('SELECT status FROM run WHERE record_id=?').get(run)).toEqual({
      status: 'ok',
    })
  } finally {
    database.close()
  }
})
