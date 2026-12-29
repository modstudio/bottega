import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { hubTypedQuestionReport, typedQuestionLabelResolver } from './typed-question-report.ts'

test('only note_duplicate resolves pair outcome labels', () => {
  const database = null as unknown as Database
  expect(typedQuestionLabelResolver('note_duplicate', database)).toBeFunction()
  expect(typedQuestionLabelResolver('note_class', database)).toBeNull()
})

test('note precision counts answered suggestions and reports the rest as not looked at', () => {
  const database = new Database(':memory:')
  database.run(`CREATE TABLE typed_question_answer (question_id TEXT, question_version INTEGER,
    subject_kind TEXT, subject_ref TEXT, answer_json TEXT, input_tokens INTEGER,
    latency_ms INTEGER, error TEXT, model TEXT, created_at TEXT)`)
  database.run(`CREATE TABLE typed_question_outcome (record_id TEXT, question_id TEXT,
    question_version INTEGER, subject_ref TEXT, label INTEGER, source TEXT, created_at TEXT)`)
  for (const subject of ['same', 'distinct', 'silent', 'filed'])
    database.run(
      `INSERT INTO typed_question_answer VALUES
       ('note_duplicate',1,'note-pair',?,'{"noul":0.9}',1,1,NULL,'jev','2026-01-01')`,
      [subject],
    )
  for (const [subject, label, source] of [
    ['same', 1, 'same-as'],
    ['distinct', 0, 'distinct'],
    ['filed', 0, 'filed'],
  ] as const)
    database.run(
      `INSERT INTO typed_question_outcome VALUES (?,'note_duplicate',1,?,?,?,'2026-01-02')`,
      [subject, subject, label, source],
    )
  expect(hubTypedQuestionReport({}, database)[0]).toMatchObject({
    judged: 2,
    confirmed: 1,
    notLookedAt: 2,
    precision: 0.5,
    labeled: 3,
  })
})
