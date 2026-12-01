import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { noteClassBacktest, readNewestNoteClassHandLabels } from './note-class-backtest.ts'
import type { NoteRow } from './note-row.ts'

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

test('the backtest includes stale notes, reports unresolved labels, and excludes unanswered rows', async () => {
  const database = new Database(':memory:')
  database.run(`CREATE TABLE typed_question_outcome(
    record_id TEXT PRIMARY KEY, question_id TEXT, question_version INTEGER,
    subject_ref TEXT, label_choice TEXT, source TEXT, created_at TEXT
  )`)
  const insert = database.prepare('INSERT INTO typed_question_outcome VALUES (?,?,?,?,?,?,?)')
  const classes = ['C1', 'C2', 'C4', 'C5', 'C6', 'C7', 'C10', 'C11', 'C12', 'C13']
  const notes = classes.flatMap((label, classIndex) =>
    Array.from({ length: 2 }, (_, index): NoteRow => {
      const recordId = `note-${classIndex}-${index}`
      insert.run(`label-${recordId}`, 'note_class', 3, recordId, label, 'hand-label', '2026-01-01')
      return {
        record_id: recordId,
        number: classIndex * 2 + index + 1,
        label: `DEV-${classIndex * 2 + index + 1}`,
        project: PLATFORM_SLUG,
        text: label,
        area: null,
        anchors: [],
        sightings: 1,
        created_at: '2026-01-01',
        last_seen_at: '2026-01-01',
        stale_at: recordId === 'note-0-0' ? '2026-01-02' : null,
        stale_reason: recordId === 'note-0-0' ? 'removed' : null,
        promoted_task: null,
      }
    }),
  )
  insert.run(
    'label-other-project',
    'note_class',
    3,
    'other-project-note',
    'C1',
    'hand-label',
    '2026-01-01',
  )
  insert.run('label-unanswered', 'note_class', 3, 'unanswered', 'none', 'hand-label', '2026-01-01')
  notes.push({
    record_id: 'unanswered',
    number: 21,
    label: 'DEV-21',
    project: PLATFORM_SLUG,
    text: 'none',
    area: null,
    anchors: [],
    sightings: 1,
    created_at: '2026-01-01',
    last_seen_at: '2026-01-01',
    stale_at: null,
    stale_reason: null,
    promoted_task: null,
  })
  const asked: string[] = []
  const report = await noteClassBacktest(
    { project: PLATFORM_SLUG, version: 3, against: 1, seed: 'seed', include: [] },
    {
      database: () => database,
      listNotes: async (filters) => (filters?.actionable ? notes.slice(1) : notes),
      ask: async (input) => {
        asked.push(input.subjectRef)
        if (input.subjectRef === 'unanswered') return null
        return {
          answer: { choice: String(input.state), confidence: 0.9, probabilities: {} },
          reused: true,
        }
      },
      credential: async () => ({ available: true }),
    },
  )
  expect(report.labels).toBe(21)
  expect(report.unresolvedLabels).toBe(1)
  expect(report.fit + report.heldOut).toBe(20)
  expect(report.unanswered).toEqual({ candidate: 1, incumbent: 1 })
  expect(report.unbiasedShare).toBeNull()
  expect(asked).toContain('note-0-0')
  expect(asked).not.toContain('other-project-note')
  database.close()
})

test('the backtest refuses with the credential availability reason before reading or asking', async () => {
  let touched = false
  const unavailableReason = `note_class backtest cannot run: the typesafe/api-key credential is not configured; run ${PLATFORM_SLUG} credential set typesafe/api-key`
  const unavailable = noteClassBacktest(
    { project: PLATFORM_SLUG, version: 3, against: 1, seed: 'seed', include: [] },
    {
      credential: async () => ({
        available: false,
        reason: unavailableReason,
      }),
      database: () => {
        touched = true
        throw new Error('database should not be read')
      },
      listNotes: async () => {
        touched = true
        throw new Error('notes should not be read')
      },
      ask: async () => {
        touched = true
        throw new Error('ask should not run')
      },
    },
  )
  await expect(unavailable).rejects.toThrow(unavailableReason)
  expect(touched).toBe(false)
})
