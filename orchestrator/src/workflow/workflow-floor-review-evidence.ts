// concern: recorded review evidence for workflow floors
import type { Database } from 'bun:sqlite'
import {
  reviewRoundTriageComplete,
  reviewsForTriage,
  type TriageReviewRow,
} from '../review/review-group.ts'
import { reviewLineage } from '../review/review-lineage-store.ts'
import type { ValidatedEvidence } from './workflow-floor.ts'
import { requireReturnedStepFreshness } from './workflow-floor-artifact-freshness.ts'

type CursorIdentity = {
  branch: string | null
  project: string
  workflowKey: string
  workflowTaskRecordId?: string | null
  returnedAt?: string
  stepActivatedAt: string
}

export function gatherReview(
  recordId: string,
  identity: CursorIdentity,
  d: Database,
): ValidatedEvidence['review'] {
  const review = d
    .query<
      {
        record_id: string
        number: number
        recorded_at: string
        project_name: string | null
        patch_id: string | null
        zero_context_patch_id: string | null
        path_set: string | null
      },
      [string]
    >(
      `SELECT r.record_id,r.number,r.recorded_at,p.name AS project_name, r.patch_id,r.zero_context_patch_id,r.path_set
         FROM review r LEFT JOIN project p ON p.record_id=r.project_record_id
        WHERE r.record_id=?`,
    )
    .get(recordId)
  if (!review) throw new Error(`--review ${recordId} does not exist`)
  requireReturnedStepFreshness(
    identity,
    'review',
    review.recorded_at,
    'record a fresh review, then cite it with --review',
  )
  if (identity.returnedAt && review.recorded_at <= identity.returnedAt)
    throw new Error(
      'the review predates the return; record a fresh review, then cite it with --review',
    )
  if (review.project_name !== identity.project)
    throw new Error(
      `--review ${review.number} project is ${review.project_name ?? 'unset'}, not this cursor's ${identity.project}`,
    )
  const lineage = identity.branch ? reviewLineage(d, identity.project, identity.branch) : []
  const branchMatch = identity.branch ? `ru.branch IN (${lineage.map(() => '?').join(',')})` : '0'
  const bound = d
    .query<{ branch: string | null }, (string | null)[]>(
      `SELECT ru.branch
         FROM review_lens rl JOIN run ru ON ru.record_id=rl.run_record_id
        WHERE rl.review_record_id=?
          AND (${branchMatch} OR ru.task_record_id=?)
        ORDER BY CASE WHEN ${branchMatch} THEN 0 ELSE 1 END, ru.started_at,rl.record_id LIMIT 1`,
    )
    .get(recordId, ...lineage, identity.workflowTaskRecordId ?? null, ...lineage)
  if (!bound)
    throw new Error(
      `--review ${review.number} has no lens run on branch ${identity.branch ?? 'unset'} or task ${identity.workflowKey || 'unset'}`,
    )
  const branch = identity.branch ?? bound.branch
  const grouped = reviewsForTriage(
    d,
    {
      project: identity.project,
      branch: branch ?? '',
      patchId: review.patch_id ?? '',
      zeroContextPatchId: review.zero_context_patch_id,
      pathSet: review.path_set === null ? [] : (JSON.parse(review.path_set) as string[]),
    },
    recordId,
  )
  const rounds =
    review.patch_id === null || review.path_set === null
      ? grouped.branchReviews.filter(({ reviewRecordId }) => reviewRecordId === recordId)
      : grouped.reviews
  const reviews = identity.returnedAt
    ? rounds.filter(({ recordedAt }) => recordedAt > identity.returnedAt!)
    : rounds
  const unfinishedReviewIds = reviews
    .filter((review) => !reviewRoundTriageComplete(review))
    .map(({ reviewNumber }) => reviewNumber)
  return {
    recordId,
    number: review.number,
    allFindingsDisposed: reviews.every(({ findings }) =>
      findings.every(({ disposition }) => disposition !== null),
    ),
    allLensesGraded: reviewRoundsHaveTriageEvidence(reviews),
    ...(unfinishedReviewIds.length ? { unfinishedReviewIds } : {}),
  }
}

/** Whether settled review rounds include at least one evidence-bearing lens result. */
export function reviewRoundsHaveTriageEvidence(reviews: readonly TriageReviewRow[]): boolean {
  return (
    reviews.length > 0 &&
    reviews.every(reviewRoundTriageComplete) &&
    reviews.some((review) => review.lenses.some((lens) => lens.graded))
  )
}
