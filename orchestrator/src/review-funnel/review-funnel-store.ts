// concern: review-funnel-store
/** Reads the local evidence rows used by review-funnel reports. */
import type { Database } from 'bun:sqlite'
import { sameChangeSql } from '../evidence/evidence-query.ts'
import { type LocalRowSpaceFilter, localRowSpaceFilter } from '../record/local-row-command-space.ts'
import { acceptedReviewFindingSql, uniqueReviewFindingSql } from '../review/review-evidence-sql.ts'
import type { ReviewFunnelFacts, ReviewFunnelVerdict } from './decide-review-funnel.ts'
import type { FunnelReportDecisionRow, FunnelReportFindingRow } from './review-funnel-report.ts'

export type ReviewFunnelRebaseCarryRow = {
  recordId: string
  projectRecordId?: string | null
  facts: ReviewFunnelFacts
  verdict: ReviewFunnelVerdict
}

export function reviewFunnelRebaseCarryRows(
  database: Database,
  space?: LocalRowSpaceFilter,
): ReviewFunnelRebaseCarryRow[] {
  const owner = localRowSpaceFilter('project_record_id', space)
  return database
    .query<
      { record_id: string; project_record_id: string | null; facts: string; verdict: string },
      (string | number)[]
    >(
      `SELECT record_id,project_record_id,facts,verdict FROM review_funnel_decision WHERE ${owner.sql} ORDER BY recorded_at,record_id`,
    )
    .all(...owner.args)
    .map((row) => ({
      recordId: row.record_id,
      ...(space ? { projectRecordId: row.project_record_id } : {}),
      facts: JSON.parse(row.facts) as ReviewFunnelFacts,
      verdict: JSON.parse(row.verdict) as ReviewFunnelVerdict,
    }))
}

export function reviewFunnelDecisionRows(
  database: Database,
  space?: LocalRowSpaceFilter,
): FunnelReportDecisionRow[] {
  const owner = localRowSpaceFilter('decision.project_record_id', space)
  return database
    .query<Record<string, unknown>, (string | number)[]>(
      `SELECT project.name AS project,decision.stack,decision.task_key,decision.patch_id,
            decision.path_set,decision.surface,decision.outcome,decision.verdict,decision.recorded_at
       FROM review_funnel_decision decision
       LEFT JOIN project ON project.record_id=decision.project_record_id
      WHERE ${owner.sql} ORDER BY decision.recorded_at,decision.record_id`,
    )
    .all(...owner.args)
    .map((row) => ({
      project: String(
        row.project ?? (space ? '—' : JSON.parse(String(row.verdict)).change.project),
      ),
      stack: row.stack == null ? null : String(row.stack),
      taskKey: row.task_key == null ? null : String(row.task_key),
      patchId: String(row.patch_id),
      pathSet: String(row.path_set),
      surface: String(row.surface) as FunnelReportDecisionRow['surface'],
      outcome: String(row.outcome) as FunnelReportDecisionRow['outcome'],
      verdict: JSON.parse(String(row.verdict)) as ReviewFunnelVerdict,
      recordedAt: String(row.recorded_at),
    }))
}

export function reviewFunnelFindingRows(
  database: Database,
  space?: LocalRowSpaceFilter,
): FunnelReportFindingRow[] {
  const owner = localRowSpaceFilter('review.project_record_id', space)
  return database
    .query<Record<string, unknown>, (string | number)[]>(
      `SELECT project.name AS project,
            (SELECT decision.stack FROM review_funnel_decision decision
              WHERE decision.project_record_id=review.project_record_id
                AND ${sameChangeSql('decision', 'review')}
              ORDER BY decision.recorded_at DESC LIMIT 1) AS stack,
            review.tier,review.round,
            SUM(CASE WHEN ${acceptedReviewFindingSql()} THEN 1 ELSE 0 END) AS accepted,
            SUM(CASE WHEN ${uniqueReviewFindingSql()} THEN 1 ELSE 0 END) AS unique_count
       FROM review
       ${space ? 'LEFT JOIN' : 'JOIN'} project ON project.record_id=review.project_record_id
       LEFT JOIN review_finding finding ON finding.review_record_id=review.record_id
      WHERE ${owner.sql} AND review.tier IS NOT NULL AND review.round IS NOT NULL
      GROUP BY review.record_id,project.name,stack,review.tier,review.round`,
    )
    .all(...owner.args)
    .map((row) => ({
      project: String(row.project ?? '—'),
      stack: row.stack == null ? null : String(row.stack),
      tier: Number(row.tier),
      round: Number(row.round),
      accepted: Number(row.accepted),
      unique: Number(row.unique_count),
    }))
}
