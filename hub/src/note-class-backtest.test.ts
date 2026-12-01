import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readNewestNoteClassHandLabels } from './note-class-backtest.ts'

test('the newest hand label wins by created_at and then record_id', () => {
  const database = new Database(':memory:')
  database.run(`CREATE TABLE typed_question_outcome(
    record_id TEXT PRIMARY KEY, question_id TEXT, question_version INTEGER,
    subject_ref TEXT, label_choice TEXT, source TEXT, created_at TEXT
  )`)
  const insert = database.prepare('INSERT INTO typed_question_outcome VALUES (?,?,?,?,?,?,?)')
  insert.run('older', 'note_class', 3, 'note-1', 'C1', 'hand-label', '2026-01-01')
  insert.run('tie-a', 'note_class', 3, 'note-1', 'C2', 'hand-label', '2026-01-02')
  insert.run('tie-z', 'note_class', 3, 'note-1', 'C10', 'hand-label', '2026-01-02')
  insert.run('ignored-source', 'note_class', 3, 'note-2', 'C1', 'merge', '2026-01-03')
  insert.run('ignored-null', 'note_class', 3, 'note-3', null, 'hand-label', '2026-01-03')
  insert.run('other-version', 'note_class', 2, 'note-4', 'C4', 'hand-label', '2026-01-03')
  expect(readNewestNoteClassHandLabels(database, 3)).toEqual([
    { subjectRef: 'note-1', label: 'C10' },
  ])
  database.close()
})
