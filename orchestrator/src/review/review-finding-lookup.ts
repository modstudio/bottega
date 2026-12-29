// concern: review-finding-lookup
/** Resolves a run's finding by the ordinal shown for it, and the link between two. Reads only. */

import type { Database } from 'bun:sqlite'

/** The finding this run produced under the review-level ordinal shown for it. */
export function findingForRunReviewOrdinal(
  database: Database,
  runId: string,
  ordinal: number,
): {
  record_id: string
  review_record_id: string
  duplicate_of_finding_record_id: string | null
} | null {
  return database
    .query<
      {
        record_id: string
        review_record_id: string
        duplicate_of_finding_record_id: string | null
      },
      [number, string]
    >(
      `SELECT finding.record_id,finding.review_record_id,finding.duplicate_of_finding_record_id
         FROM review_lens scored_lens
         JOIN review_finding finding
           ON finding.review_record_id=scored_lens.review_record_id AND finding.ordinal=?
         JOIN review_lens finding_lens ON finding_lens.record_id=finding.review_lens_record_id
        WHERE scored_lens.run_record_id=? AND finding_lens.run_record_id=scored_lens.run_record_id`,
    )
    .get(ordinal, runId)
}

/** Whether `--duplicate` links these two findings, in either direction. */
export function findingPairLinked(database: Database, firstId: string, secondId: string): boolean {
  return Boolean(
    database
      .query(
        `SELECT 1 FROM review_finding
          WHERE (record_id=?1 AND duplicate_of_finding_record_id=?2)
             OR (record_id=?2 AND duplicate_of_finding_record_id=?1)`,
      )
      .get(firstId, secondId),
  )
}
