// concern: typed-question-report
/** Reads typed-question evidence and joins question-specific outcomes. */

import type { Database } from 'bun:sqlite'
import {
  type TypedQuestionAnswerRow,
  typedQuestionBlocks,
} from '../../../shared/typed-question/typed-question-blocks.ts'
import type { TypedQuestionReportBlock } from '../../../shared/typed-question/typed-question-render.ts'
import { db } from '../database/db.ts'
import { questionsForRunChain } from '../run/question-open.ts'
import { TERMINAL_RUN_STATUS_SQL } from '../run/run-status.ts'
import { findingDuplicateAnswer } from './finding-distinct.ts'
import { FINDING_DUPLICATE_QUESTION } from './finding-duplicate-question.ts'
import {
  SPEC_UNSETTLED_QUESTION,
  SPEC_UNSETTLED_QUESTION_V2,
  specSubjectKindJob,
  specSubjectKinds,
} from './spec-unsettled-question.ts'

export const TYPED_QUESTION_DECLARATIONS = [
  SPEC_UNSETTLED_QUESTION,
  SPEC_UNSETTLED_QUESTION_V2,
  FINDING_DUPLICATE_QUESTION,
] as const

/** The threshold of the current declaration for this exact version, or null. */
function declaredThreshold(questionId: string, questionVersion: number): number | null {
  const declared = TYPED_QUESTION_DECLARATIONS.find(
    (question) => question.id === questionId && question.version === questionVersion,
  )
  return declared ? declared.threshold : null
}

export async function specUnsettledLabel(
  database: Database,
  subjectRef: string,
  subjectKind: string,
): Promise<boolean | null> {
  const job = specSubjectKindJob(subjectKind)
  if (!job) return null
  const result = database
    .query(
      `WITH RECURSIVE matched_root(record_id) AS (
         SELECT record_id FROM run
          WHERE job=? AND parent_run_record_id IS NULL AND spec_sha=?
       ), chain(root_id,record_id,status) AS (
         SELECT record_id,record_id,status FROM run WHERE record_id IN matched_root
         UNION ALL
         SELECT chain.root_id,child.record_id,child.status FROM chain
         JOIN run child ON child.parent_run_record_id=chain.record_id
       )
       SELECT (SELECT COUNT(*) FROM matched_root) AS roots,
         NOT EXISTS(SELECT 1 FROM chain WHERE status NOT IN ${TERMINAL_RUN_STATUS_SQL}) AS terminal`,
    )
    .get(job, subjectRef) as { roots: number; terminal: number }
  const roots = database
    .query<{ record_id: string }, [string, string]>(
      'SELECT record_id FROM run WHERE job=? AND parent_run_record_id IS NULL AND spec_sha=?',
    )
    .all(job, subjectRef)
  if (
    (
      await Promise.all(roots.map(({ record_id }) => questionsForRunChain(database, record_id)))
    ).some((questions) => questions.length > 0)
  )
    return true
  if (result.roots > 0 && result.terminal) return false
  return null
}

export function findingDuplicateLabel(database: Database, subjectRef: string): boolean | null {
  const [firstId, secondId, ...rest] = subjectRef.split(':')
  if (!firstId || !secondId || rest.length) return null
  const findings = database
    .query(
      `SELECT record_id,duplicate_of_finding_record_id,disposition
         FROM review_finding WHERE record_id IN (?,?)`,
    )
    .all(firstId, secondId) as {
    record_id: string
    duplicate_of_finding_record_id: string | null
    disposition: string | null
  }[]
  if (findings.length !== 2) return null
  if (
    findings.some(
      (finding) =>
        finding.duplicate_of_finding_record_id ===
        (finding.record_id === firstId ? secondId : firstId),
    )
  )
    return true
  return findings.every((finding) => finding.disposition !== null) ? false : null
}

export async function typedQuestionReport(
  options: { question?: string; days?: number; job?: string },
  database: Database = db(),
): Promise<TypedQuestionReportBlock[]> {
  const clauses: string[] = []
  const parameters: (string | number)[] = []
  if (options.question) {
    clauses.push('question_id=?')
    parameters.push(options.question)
  }
  if (options.days !== undefined) {
    clauses.push("datetime(created_at) >= datetime('now', '-' || ? || ' days')")
    parameters.push(options.days)
  }
  if (options.job) {
    const kinds = specSubjectKinds(options.job)
    clauses.push(`subject_kind IN (${kinds.map(() => '?').join(',')})`)
    parameters.push(...kinds)
  }
  const rows = database
    .query(
      `SELECT question_id,question_version,subject_kind,subject_ref,answer_json,input_tokens,latency_ms,error,model
       FROM typed_question_answer ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
       ORDER BY question_id,question_version,created_at`,
    )
    .all(...parameters) as TypedQuestionAnswerRow[]
  const labels = new Map<string, boolean | null>()
  for (const row of rows) {
    if (row.question_id !== SPEC_UNSETTLED_QUESTION.id) continue
    const key = `${row.subject_kind}\u0000${row.subject_ref}`
    if (!labels.has(key))
      labels.set(key, await specUnsettledLabel(database, row.subject_ref, row.subject_kind))
  }
  return typedQuestionBlocks(rows, (questionId, questionVersion) => {
    return {
      label:
        questionId === SPEC_UNSETTLED_QUESTION.id
          ? (subjectRef, subjectKind) => labels.get(`${subjectKind}\u0000${subjectRef}`) ?? null
          : questionId === FINDING_DUPLICATE_QUESTION.id
            ? (subjectRef) => findingDuplicateLabel(database, subjectRef)
            : null,
      threshold: declaredThreshold(questionId, questionVersion),
      answer:
        questionId === FINDING_DUPLICATE_QUESTION.id
          ? (subjectRef) => findingDuplicateAnswer(database, subjectRef)
          : undefined,
    }
  })
}
