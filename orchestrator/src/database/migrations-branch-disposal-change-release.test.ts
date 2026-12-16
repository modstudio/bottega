import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { applyMigrations, applyMigrationsBefore } from './migrations.ts'

test('branch disposal migration preserves rows and accepts change-release archives', () => {
  const database = new Database(':memory:')
  database.exec('PRAGMA foreign_keys=ON')
  applyMigrationsBefore(database, '0253_branch_disposal_change_release')
  const project = newRecordId()
  database
    .query(
      "INSERT INTO project (record_id,name,path,settings) VALUES (?,'fixture','/fixture','{}')",
    )
    .run(project)
  const insert = database.query(
    `INSERT INTO branch_disposal
      (record_id,project_record_id,branch,tip,task_key,reason,note,archive_ref,archive_expires_at,actor_session,disposed_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insert.run(
    newRecordId(),
    project,
    'old',
    'a'.repeat(40),
    'DEV-1',
    'abandoned',
    'old row',
    'refs/orch/archive/old',
    '2027-01-01T00:00:00.000Z',
    'session',
    '2026-12-16T00:00:00.000Z',
  )

  applyMigrations(database)

  insert.run(
    newRecordId(),
    project,
    'released',
    'b'.repeat(40),
    'DEV-2',
    'change-release',
    'change release',
    'refs/orch/archive/released',
    '2027-01-01T00:00:00.000Z',
    'session',
    '2026-12-16T00:00:00.000Z',
  )
  expect(database.query('SELECT branch,reason FROM branch_disposal ORDER BY branch').all()).toEqual(
    [
      { branch: 'old', reason: 'abandoned' },
      { branch: 'released', reason: 'change-release' },
    ],
  )
  database.close()
})
