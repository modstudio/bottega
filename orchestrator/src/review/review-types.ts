// concern: review-types

import type { ChangeIdentityGitRunner } from './change-identity.ts'
import type { ReviewGitResult } from './review-lineage-git.ts'
import type { ReviewRole } from './review-role.ts'
import type {
  ReviewCoverage,
  ReviewLensSelectionReason,
  ReviewLimits,
  ReviewOverlap,
  ReviewReproduced,
} from './review-vocabulary.ts'

export type ReviewCoverageInput = {
  recordId: string
  patchId?: string | null
  zeroContextPatchId: string | null
  pathSet?: string | null
  commitMessage?: string | null
  outdatedReason?: string | null
  lenses: {
    lens: string
    tree: string | null
    inputTree: string | null
    branch: string | null
    baseCommit: string | null
    launchCwd: string | null
    headCommit: string | null
  }[]
}

type ReviewCarry = {
  project: string
  branch: string
  tip: string
  tree: string
  reviewRecordId: string
  reviewedCommit: string
  reviewedTree: string
  patchId: string
  zeroContextPatchId: string
  oldBase: string
  newBase: string
}

export type CoverageVerdict =
  | { kind: 'exact' }
  | ({
      kind: 'carried'
      class: 'trivial-rebase' | 'no-code-change'
      resolution: 'pin' | 'walk'
    } & Omit<ReviewCarry, 'project' | 'branch'>)
  | { kind: 'invalid'; reason: string; resolution?: 'pin' | 'walk' }

export type CoverageGitResult = ReviewGitResult
export type CoverageGitRunner = ChangeIdentityGitRunner

export type ReviewListFilter = {
  state?: 'open' | 'complete'
  project?: string
  since?: string
}

export type ReviewListRow = {
  record_id: string
  number: number
  recorded_at: string
  completed_at: string | null
  project: string | null
  branches: string[]
  tier: number | null
  risk: number | null
  size: number | null
  lens_count: number
  findings: {
    total: number
    triaged: number
    accepted: number
    modified: number
    rejected: number
    skipped: number
  }
  coverage: 'exact' | 'trivial-rebase' | 'no-code-change' | 'stale' | null
}

export type ReviewReadLens = ReviewCoverageInput['lenses'][number] & {
  recordId: string
  runId: string
  agent: string
  model: string | null
  treeInspected: string | null
  reviewRef: string
  reproduced: ReviewReproduced | null
  coverageGrade: ReviewCoverage | null
  limits: ReviewLimits | null
  overlap: ReviewOverlap | null
}

export type RunRow = {
  record_id: string
  agent: string
  model: string | null
  lens: string | null
  review_role: ReviewRole | null
  job: string
  status: string
  output_path: string | null
  input_tree: string | null
  head_commit: string | null
  repo: string | null
  project_record_id: string | null
  base_commit: string | null
  review_ref: string | null
  changed_paths: string | null
  branch: string | null
  launch_key: string | null
  selection_reason: ReviewLensSelectionReason | null
  prompt_path: string | null
}

export type ReviewChangeRange = { from: string; to: string; paths: string[] | null }
