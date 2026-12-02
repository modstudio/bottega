import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { newRecordId } from '../../shared/record-id.ts'
import { typedQuestionStateIdentity } from '../../shared/typed-question/state-identity.ts'
import { db, writeTransaction } from './db.ts'
import {
  classifyProjectNotes,
  declaredNoteClassQuestion,
  readProjectNoteClassAnswers,
} from './note-classification-service.ts'
import { NOTE_CLASS_QUESTIONS } from './typed-question-declarations.ts'
import { askHubTypedQuestionWithReuse } from './typed-question-service.ts'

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

function recordTypedQuestionAnswer(values: readonly (string | number | null)[]): void {
  writeTransaction((database) => {
    database
      .query(
        `INSERT INTO typed_question_answer
         (record_id,question_id,question_version,subject_kind,subject_ref,state_sha,state_json,
          answer_json,model,input_tokens,latency_ms,error,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(...values)
  })
}

test('classifying the same version and state twice counts the second pass as reused', async () => {
  const reuseNotes = notes.map((note) => ({ ...note, record_id: newRecordId() }))
  const listCalls: unknown[] = []
  const clientCalls: unknown[] = []
  const classifiedNotes = async (filter: unknown) => {
    listCalls.push(filter)
    return { notes: reuseNotes, total: reuseNotes.length }
  }
  const ask = (input: Parameters<typeof askHubTypedQuestionWithReuse>[0]) =>
    askHubTypedQuestionWithReuse(input, {
      ask: async (question, state) => {
        clientCalls.push({ question, state })
        return {
          kind: 'answer',
          answer: { choice: 'none', confidence: 0.9, probabilities: {} },
          model: 'jev',
          inputTokens: 1,
          latencyMs: 1,
        }
      },
      database: db,
      record: (_database, values) => recordTypedQuestionAnswer(values),
    })
  const deps = { listNotes: classifiedNotes, ask, database: db }
  expect(await classifyProjectNotes('workshop', 3, deps)).toEqual({
    asked: 2,
    reused: 0,
    failed: 0,
  })
  expect(clientCalls).toHaveLength(2)
  clientCalls.length = 0
  expect(await classifyProjectNotes('workshop', 3, deps)).toEqual({
    asked: 0,
    reused: 2,
    failed: 0,
  })
  expect(listCalls).toEqual([
    { project: 'workshop', actionable: true },
    { project: 'workshop', actionable: true },
  ])
  expect(clientCalls).toHaveLength(0)
})

test('a typed-question client error is counted as a failed classification', async () => {
  const listCalls: unknown[] = []
  const classifiedNotes = async (filter: unknown) => {
    listCalls.push(filter)
    return { notes: [{ ...notes[0]!, record_id: newRecordId() }], total: 1 }
  }
  const ask = (input: Parameters<typeof askHubTypedQuestionWithReuse>[0]) =>
    askHubTypedQuestionWithReuse(input, {
      ask: async () => ({
        kind: 'error',
        error: 'classifier unavailable',
        latencyMs: 1,
      }),
      database: db,
      record: (_database, values) => recordTypedQuestionAnswer(values),
    })
  expect(
    await classifyProjectNotes('workshop', 3, { listNotes: classifiedNotes, ask, database: db }),
  ).toEqual({ asked: 0, reused: 0, failed: 1 })
  expect(listCalls).toEqual([{ project: 'workshop', actionable: true }])
})

test('an undeclared version refusal names every declared version', () => {
  const declaredVersions = [...NOTE_CLASS_QUESTIONS]
    .sort((left, right) => left.version - right.version)
    .map(({ version }) => `v${version}`)
    .join(', ')
  expect(() => declaredNoteClassQuestion(99)).toThrow(
    new Error(`note_class v99 is not declared; declared versions: ${declaredVersions}`),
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
