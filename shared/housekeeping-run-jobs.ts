export const RELEASE_TREE_JOB = 'release-tree'
export const HOOK_TREE_JOB = 'hook-tree'
export const LANDING_TREE_JOB = 'landing-tree'
export const CANON_MIRROR_JOB = 'canon-mirror'
export const ISSUE_BEFORE_TREE_JOB = 'issue-before-tree'

export const HOUSEKEEPING_RUN_JOBS = [
  HOOK_TREE_JOB,
  RELEASE_TREE_JOB,
  LANDING_TREE_JOB,
  CANON_MIRROR_JOB,
  ISSUE_BEFORE_TREE_JOB,
] as const

/** Keep lifecycle visibility while omitting release checkouts from a query. */
export function excludeReleaseCheckoutSql(jobColumn: 'job' | 'run.job'): string {
  return `${jobColumn}<>'${RELEASE_TREE_JOB}'`
}
