import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { typedQuestionStateIdentity } from '../../shared/typed-question/state-identity.ts'
import {
  classifyProjectNotes,
  declaredNoteClassQuestion,
  readProjectNoteClassAnswers,
} from './note-classification-service.ts'

const notes = [
  {
    record_id: 'note-1',
    label: 'workshop#1',
    number: 1,
    project: 'workshop',
    text: 'current note one',
    sightings: 1,
    created_at: '2026-01-01',
    last_seen_at: '2026-01-01',
    stale_at: null,
    stale_reason: null,
    promoted_task: null,
  },
  {
    record_id: 'note-2',
    label: 'workshop#2',
    number: 2,
    project: 'workshop',
    text: 'current note two',
    sightings: 1,
    created_at: '2026-01-01',
    last_seen_at: '2026-01-01',
    stale_at: null,
    stale_reason: null,
    promoted_task: null,
  },
]

const listNotes = async () => ({ notes, total: notes.length })

test('classifying the same version and state twice counts the second pass as reused', async () => {
  const asked = new Set<string>()
  const ask = async (input: {
    subjectRef: string
    question: { version: number }
    state: unknown
  }) => {
    const key = `${input.question.version}:${input.subjectRef}:${JSON.stringify(input.state)}`
    const reused = asked.has(key)
    asked.add(key)
    return { answer: { choice: 'none', confidence: 0.9, probabilities: {} }, reused }
  }
  const deps = { listNotes, ask, database: () => new Database(':memory:') }
  expect(await classifyProjectNotes('workshop', 3, deps)).toEqual({
    asked: 2,
    reused: 0,
    failed: 0,
  })
  expect(await classifyProjectNotes('workshop', 3, deps)).toEqual({
    asked: 0,
    reused: 2,
    failed: 0,
  })
})

test('an undeclared version refusal names every declared version', () => {
  expect(() => declaredNoteClassQuestion(99)).toThrow(
    'note_class v99 is not declared; declared versions: v1, v2, v3',
  )
})

test('answer reads select the newest answer at each note current state', async () => {
  const database = new Database(':memory:')
  database.run(`CREATE TABLE typed_question_answer(
    record_id TEXT PRIMARY KEY, question_id TEXT, question_version INTEGER,
    subject_kind TEXT, subject_ref TEXT, state_sha TEXT, answer_json TEXT,
    error TEXT, created_at TEXT
  )`)
  const insert = database.prepare(`INSERT INTO typed_question_answer VALUES (?,?,?,?,?,?,?,?,?)`)
  insert.run(
    'answer-old-state',
    'note_class',
    3,
    'note',
    'note-1',
    typedQuestionStateIdentity('old text'),
    '{"choice":"C1","confidence":0.95}',
    null,
    '2026-01-03',
  )
  insert.run(
    'answer-current-old',
    'note_class',
    3,
    'note',
    'note-1',
    typedQuestionStateIdentity(notes[0]!.text),
    '{"choice":"C1","confidence":0.6}',
    null,
    '2026-01-01',
  )
  insert.run(
    'answer-current-new',
    'note_class',
    3,
    'note',
    'note-1',
    typedQuestionStateIdentity(notes[0]!.text),
    '{"choice":"C2","confidence":0.8}',
    null,
    '2026-01-02',
  )
  expect(
    await readProjectNoteClassAnswers('workshop', 3, {
      listNotes,
      ask: async () => null,
      database: () => database,
    }),
  ).toEqual([
    {
      record_id: 'note-1',
      label: 'workshop#1',
      text: 'current note one',
      version: 3,
      choice: 'C2',
      confidence: 0.8,
    },
  ])
})

test('a store read failure refuses with a remedy instead of returning no answers', async () => {
  await expect(
    readProjectNoteClassAnswers('workshop', 3, {
      listNotes,
      ask: async () => null,
      database: () => {
        throw new Error('store unavailable')
      },
    }),
  ).rejects.toThrow(`store unavailable; run \`${PLATFORM_SLUG} record doctor\`, then retry`)
})
