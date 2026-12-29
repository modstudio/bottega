// concern: finding-distinct
/** Records and reads the answer somebody gave about one pair of review findings. */

import type { Database } from 'bun:sqlite'
import { newRecordId } from '../../../shared/record-id.ts'
import { db, nowIso, writeTransaction } from '../database/db.ts'
import { parseFindingReference } from '../review/review-duplicate-link.ts'
import { findingForRunReviewOrdinal, findingPairLinked } from '../review/review-finding-lookup.ts'
import { resolveRunIdentifier } from '../run/run-identifier.ts'
import {
  FINDING_DUPLICATE_QUESTION,
  findingPairSubjectRef,
  parseFindingPairSubjectRef,
} from './finding-duplicate-question.ts'

function findingNamed(database: Database, value: string) {
  const reference = parseFindingReference(value)
  const runId = resolveRunIdentifier(database, reference.runId)
  const finding = findingForRunReviewOrdinal(database, runId, reference.ordinal)
  if (!finding) {
    throw new Error(
      `finding ${value} does not belong to that run; use a review-level ordinal shown for it`,
    )
  }
  return finding
}

/** A no. A yes is the `--duplicate` link, so a linked pair cannot also be ruled distinct. */
export function recordFindingPairDistinct(first: string, second: string): void {
  const database = db()
  const a = findingNamed(database, first)
  const b = findingNamed(database, second)
  if (a.record_id === b.record_id) throw new Error('a finding cannot be distinct from itself')
  if (findingPairLinked(database, a.record_id, b.record_id)) {
    throw new Error(
      `${first} and ${second} are already linked by --duplicate and count as the same; name a pair that is not linked`,
    )
  }
  writeTransaction(() => {
    database
      .query(
        `INSERT INTO typed_question_outcome
         (record_id,question_id,question_version,subject_ref,label,source,created_at)
         VALUES (?,?,?,?,0,'distinct',?)`,
      )
      .run(
        newRecordId(),
        FINDING_DUPLICATE_QUESTION.id,
        FINDING_DUPLICATE_QUESTION.version,
        findingPairSubjectRef(a.record_id, b.record_id),
        nowIso(),
      )
  })
}

/** Yes when the pair is linked, no when ruled distinct, null when nobody answered. */
export function findingDuplicateAnswer(database: Database, subjectRef: string): boolean | null {
  const pair = parseFindingPairSubjectRef(subjectRef)
  if (!pair) return null
  if (findingPairLinked(database, ...pair)) return true
  const distinct = database
    .query(
      `SELECT 1 FROM typed_question_outcome
        WHERE question_id=? AND question_version=? AND subject_ref=? AND label=0`,
    )
    .get(FINDING_DUPLICATE_QUESTION.id, FINDING_DUPLICATE_QUESTION.version, subjectRef)
  return distinct ? false : null
}
