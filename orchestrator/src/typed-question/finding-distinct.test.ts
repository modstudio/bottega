import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import { findingDuplicateAnswer, recordFindingPairDistinct } from './finding-distinct.ts'
import { FINDING_DUPLICATE_QUESTION, findingPairSubjectRef } from './finding-duplicate-question.ts'
import { typedQuestionReport } from './typed-question-report.ts'

/** One triaged finding by its own findings run, named as the suggestion line names it. */
function finding(reviewId: string, ordinal: number): { id: string; name: string } {
  const database = db()
  const runId = newRecordId()
  database
    .query(
      `INSERT INTO run
       (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,status,turn,
        project_record_id)
       VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM run),?,'codex','review-lens','prompt',1,
               'prompt','ok',1,?)`,
    )
    .run(runId, new Date().toISOString(), fixtureProjectRecordId(database))
  const { number } = database
    .query<{ number: number }, [string]>('SELECT number FROM run WHERE record_id=?')
    .get(runId)!
  const lensId = newRecordId()
  database
    .query(
      `INSERT INTO review_lens
       (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify)
       VALUES (?,?,?,'correctness','codex','[]','[]','[]','[]')`,
    )
    .run(lensId, reviewId, runId)
  const id = newRecordId()
  database
    .query(
      `INSERT INTO review_finding
       (record_id,review_record_id,review_lens_record_id,ordinal,severity,location,evidence,proposed_correction,disposition)
       VALUES (?,?,?,?,'high','file.ts:1','evidence','fix','accepted')`,
    )
    .run(id, reviewId, lensId, ordinal)
  return { id, name: `${number}#${ordinal}` }
}

function review(): string {
  const id = newRecordId()
  db()
    .query(
      `INSERT INTO review (record_id,number,recorded_at) VALUES (?,(SELECT COALESCE(MAX(number),0)+1 FROM review),?)`,
    )
    .run(id, new Date().toISOString())
  return id
}

function suggested(subjectRef: string): void {
  db()
    .query(
      `INSERT INTO typed_question_answer
       (record_id,question_id,question_version,subject_kind,subject_ref,state_sha,answer_json,
        model,input_tokens,latency_ms,error,created_at)
       VALUES (?,?,?,'finding-pair',?,'state','{"noul":0.9}','jev',1,1,NULL,?)`,
    )
    .run(
      newRecordId(),
      FINDING_DUPLICATE_QUESTION.id,
      FINDING_DUPLICATE_QUESTION.version,
      subjectRef,
      new Date().toISOString(),
    )
}

test('a distinct ruling is counted, a link confirms, and silence is not looked at', async () => {
  const reviewId = review()
  const [a, b, c, d] = [1, 2, 3, 4].map((ordinal) => finding(reviewId, ordinal))
  const distinct = findingPairSubjectRef(a!.id, b!.id)
  const linked = findingPairSubjectRef(c!.id, d!.id)
  const silent = findingPairSubjectRef(a!.id, c!.id)
  for (const subject of [distinct, linked, silent]) suggested(subject)
  db()
    .query('UPDATE review_finding SET duplicate_of_finding_record_id=? WHERE record_id=?')
    .run(d!.id, c!.id)

  recordFindingPairDistinct(b!.name, a!.name)

  expect(findingDuplicateAnswer(db(), distinct)).toBeFalse()
  expect(findingDuplicateAnswer(db(), silent)).toBeNull()
  const [block] = await typedQuestionReport({ question: FINDING_DUPLICATE_QUESTION.id })
  expect(block).toMatchObject({ judged: 2, confirmed: 1, notLookedAt: 1, precision: 0.5 })
})

test('refuses a linked pair, a finding with itself and an ordinal the run does not have', () => {
  const reviewId = review()
  const first = finding(reviewId, 1)
  const second = finding(reviewId, 2)
  db()
    .query('UPDATE review_finding SET duplicate_of_finding_record_id=? WHERE record_id=?')
    .run(first.id, second.id)
  expect(() => recordFindingPairDistinct(first.name, second.name)).toThrow('already linked')
  expect(() => recordFindingPairDistinct(first.name, first.name)).toThrow('itself')
  expect(() => recordFindingPairDistinct(first.name, `${second.name}9`)).toThrow('ordinal')
})
