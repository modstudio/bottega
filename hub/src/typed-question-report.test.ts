import type { Database } from 'bun:sqlite'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { newRecordId } from '../../shared/record-id.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { db, writeTransaction } from './db.ts'
import { hubTypedQuestionReport, typedQuestionLabelResolver } from './typed-question-report.ts'

beforeAll(resetFixtureStore)
afterAll(resetFixtureStore)

test('only note_duplicate resolves pair outcome labels', () => {
  const database = null as unknown as Database
  expect(typedQuestionLabelResolver('note_duplicate', database)).toBeFunction()
  expect(typedQuestionLabelResolver('note_class', database)).toBeNull()
})

test('note precision counts answered suggestions and reports the rest as not looked at', () => {
  writeTransaction((database) => {
    for (const subject of ['same', 'distinct', 'silent', 'filed'])
      database
        .query(
          `INSERT INTO typed_question_answer
            (record_id,question_id,question_version,subject_kind,subject_ref,state_sha,answer_json,
             input_tokens,latency_ms,model,created_at)
           VALUES (?,'note_duplicate',1,'note-pair',?,'sha','{"noul":0.9}',1,1,'jev','2026-01-01')`,
        )
        .run(newRecordId(), subject)
    for (const [subject, label, source] of [
      ['same', 1, 'same-as'],
      ['distinct', 0, 'distinct'],
      ['filed', 0, 'filed'],
    ] as const)
      database
        .query(
          `INSERT INTO typed_question_outcome
            (record_id,question_id,question_version,subject_ref,label,source,created_at)
           VALUES (?,'note_duplicate',1,?,?,?,'2026-01-02')`,
        )
        .run(newRecordId(), subject, label, source)
  })
  expect(hubTypedQuestionReport({}, db())[0]).toMatchObject({
    judged: 2,
    confirmed: 1,
    notLookedAt: 2,
    precision: 0.5,
    labeled: 3,
  })
})
