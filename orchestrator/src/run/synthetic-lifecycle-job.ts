// concern: run
/** Identifies local synthetic rows that own architect-managed tree lifecycles. */

export const RELEASE_TREE_JOB = 'release-tree'
export const HOOK_TREE_JOB = 'hook-tree'
export const LANDING_TREE_JOB = 'landing-tree'
export const CANON_MIRROR_JOB = 'canon-mirror'
export const ISSUE_BEFORE_TREE_JOB = 'issue-before-tree'
export const SYNTHETIC_LIFECYCLE_JOBS = [
  HOOK_TREE_JOB,
  RELEASE_TREE_JOB,
  LANDING_TREE_JOB,
  CANON_MIRROR_JOB,
  ISSUE_BEFORE_TREE_JOB,
] as const
/**
 * Jobs that open pull requests or hold branches on their own schedule as the system, rather than
 * under a session's task cursor. Tree lifecycle jobs only manage trees for a session and stay out.
 */
const SYSTEM_LIFECYCLE_JOBS = [CANON_MIRROR_JOB] as const

export function isSystemLifecycleJob(job: string | null): boolean {
  return job !== null && (SYSTEM_LIFECYCLE_JOBS as readonly string[]).includes(job)
}

export function canonMirrorBranchName(key: string): string {
  return `${key}-canon-mirror`
}

export function canonMirrorPublicationBranch(job: string, key: string | null): string | null {
  return job === CANON_MIRROR_JOB && key ? canonMirrorBranchName(key) : null
}

export function isSyntheticLifecycleJob(job: string | null): boolean {
  return job !== null && (SYNTHETIC_LIFECYCLE_JOBS as readonly string[]).includes(job)
}

export function runReferenceBlockReason(runId: string | null, job: string | null): string | null {
  return runId !== null && isSyntheticLifecycleJob(job)
    ? `run ${runId} is never sent to the hosted record`
    : null
}

export function agentWorkValue<T>(job: string, value: () => T): T | null {
  return isSyntheticLifecycleJob(job) ? null : value()
}

export function assertAgentWorkRun(
  id: string,
  job: string,
  action: 'judged' | 'retried' | 'scored' | 'unvoided',
): void {
  if (!isSyntheticLifecycleJob(job)) return
  throw new Error(
    `run ${id} is a lifecycle row, not agent work; it cannot be ${action}. No action is needed because lifecycle rows are evidence-excluded`,
  )
}

/** Synthetic lifecycle rows are not agent executions and never enter agent-work statistics. */
export function agentExecutionStatsSql(alias: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error('run alias must be a SQL identifier')
  return `${alias}.job NOT IN ('${SYNTHETIC_LIFECYCLE_JOBS.join("','")}')`
}

/** Keep existing lifecycle visibility while omitting release checkouts from this query. */
export function excludeReleaseCheckoutSql(jobColumn: 'job' | 'run.job'): string {
  return `${jobColumn}<>'${RELEASE_TREE_JOB}'`
}
