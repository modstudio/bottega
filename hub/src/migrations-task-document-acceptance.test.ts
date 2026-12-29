import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripSqlComments } from '../../shared/migration-source.ts'
import { MIGRATIONS_FOLDER } from './migrations.ts'

function applyMigration(database: Database, name: string) {
  const source = readFileSync(join(MIGRATIONS_FOLDER, name), 'utf8')
  for (const statement of source.split('--> statement-breakpoint')) {
    const sql = stripSqlComments(statement).trim()
    if (sql) database.exec(sql)
  }
}

test('the acceptance and sketch roles are admitted and existing rows are kept as they were', () => {
  const database = new Database(':memory:')
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE task(record_id TEXT NOT NULL PRIMARY KEY);
    INSERT INTO task VALUES ('task-a');
    CREATE TABLE task_document(
      record_id TEXT NOT NULL PRIMARY KEY, task_key TEXT NOT NULL,
      task_record_id TEXT NOT NULL REFERENCES task(record_id),
      number INTEGER NOT NULL,
      role TEXT CHECK (role IN ('requirements', 'plan', 'research', 'handoff')),
      title TEXT NOT NULL, body TEXT NOT NULL, version TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(task_record_id, number));
    INSERT INTO task_document VALUES
      ('a','DEV-1','task-a',1,NULL,'DEV-1 Acceptance','table','v','2026-01-01','2026-01-01');
  `)

  applyMigration(database, '0055_task_document_acceptance.sql')

  const insert = (id: string, number: number, role: string) =>
    database
      .query(
        `INSERT INTO task_document VALUES (?,'DEV-1','task-a',?,?,'t','','v','2026-01-01','2026-01-01')`,
      )
      .run(id, number, role)
  insert('b', 2, 'acceptance')
  expect(() => insert('c', 3, 'acceptance')).toThrow('UNIQUE')
  expect(() => insert('d', 4, 'review')).toThrow('CHECK')
  expect(() => insert('e', 5, 'sketch')).toThrow('CHECK')

  applyMigration(database, '0057_task_document_sketch.sql')

  insert('e', 5, 'sketch')
  expect(() => insert('f', 6, 'sketch')).toThrow('UNIQUE')
  expect(() => insert('g', 7, 'review')).toThrow('CHECK')
  expect(() => insert('h', 8, 'decisions')).toThrow('CHECK')
  expect(
    database.query(`SELECT role,title,body,version FROM task_document WHERE record_id='a'`).get(),
  ).toEqual({ role: null, title: 'DEV-1 Acceptance', body: 'table', version: 'v' })
  database.close()
})
