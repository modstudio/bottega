import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations } from './migrations.ts'
import { fixtureProjectRecordId, migrationBoundaryTestDatabase } from './test-database.fixture.ts'

test('rebuilding the question reference preserves rows, audit references and collection state', () => {
  using database = migrationBoundaryTestDatabase('0263_question_flow_reference')
  const run = newRecordId()
  const question = newRecordId()
  database.run(
    `INSERT INTO run(record_id,number,project_record_id,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status)
     VALUES (?,1,?,'2026-12-31','codex','implement','sha',1,'prompt','asking')`,
    [run, fixtureProjectRecordId(database)],
  )
  database.run(
    "INSERT INTO question(record_id,number,run_record_id,asked_at,question) VALUES (?,1,?,'now','Continue?')",
    [question, run],
  )
  database.run(
    "INSERT INTO question_mutation_audit(record_id,question_record_id,action,at) VALUES (?,?,'rule','now')",
    [newRecordId(), question],
  )
  const rows = () => database.query('SELECT * FROM question').all()
  const audits = () => database.query('SELECT * FROM question_mutation_audit').all()
  const counter = () => database.query('SELECT value FROM collect_change_counter').get()
  const objects = () =>
    database
      .query(`
    SELECT name,sql FROM sqlite_schema
    WHERE tbl_name IN ('question','question_mutation_audit') AND sql IS NOT NULL
    ORDER BY name
  `)
      .all()
      .map((row) => {
        const { name, sql } = row as { name: string; sql: string }
        return {
          name,
          sql: sql.replace(
            ' REFERENCES workflow_cursor(record_id) ON UPDATE CASCADE ON DELETE SET NULL',
            '',
          ),
        }
      })
  const before = { rows: rows(), audits: audits(), objects: objects(), counter: counter() }
  applyMigrations(database)
  expect({ rows: rows(), audits: audits(), objects: objects(), counter: counter() }).toEqual(before)
  expect(database.query('SELECT "table" FROM pragma_foreign_key_list(\'question\')').all()).toEqual(
    [{ table: 'run' }],
  )
  expect(
    database
      .query('SELECT "table" FROM pragma_foreign_key_list(\'question_mutation_audit\')')
      .all(),
  ).toEqual([{ table: 'question' }])
  database.run(
    "INSERT INTO question(record_id,number,workflow_cursor_record_id,asked_at,question) VALUES (?,2,?,'now','Continue?')",
    [newRecordId(), newRecordId()],
  )
  expect(rows()).toHaveLength(2)
})
