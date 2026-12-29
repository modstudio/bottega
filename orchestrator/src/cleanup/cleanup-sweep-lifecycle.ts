// concern: sweep preparation for synthetic worktree lifecycles
import { existsSync } from 'node:fs'
import { prepareSweptMirrorCheckout } from '../canon/canon-mirror-checkout.ts'
import { db } from '../database/db.ts'
import { observeLandingTreeRelease } from '../landing-tree/release-observation.ts'
import { projectAt, projectByName } from '../project/projects.ts'
import { adoptReleaseCheckout } from '../release/release-checkout-tree.ts'
import {
  CANON_MIRROR_JOB,
  LANDING_TREE_JOB,
  RELEASE_TREE_JOB,
} from '../run/synthetic-lifecycle-job.ts'
import { landingInFlight } from './claim-reconciliation.ts'

type LifecycleSweepRow = {
  record_id: string
  job: string
  repo: string | null
  worktree: string | null
  branch: string | null
  session_id: string | null
  launch_key: string | null
  base_commit: string | null
  status: string
}

function landingTreeSweepDecision(r: LifecycleSweepRow) {
  if (!r.worktree) return { action: 'keep' as const, reason: 'landing tree path is absent' }
  return observeLandingTreeRelease({
    job: r.job,
    repo: r.repo,
    worktree: r.worktree,
    branch: r.branch,
    sessionId: r.session_id,
    launchKey: r.launch_key,
    status: r.status,
    treeExists: existsSync(r.worktree),
    landingInFlight: landingInFlightForSweep(r),
    explicitTreeRemovalRequested: false,
  })
}

function landingInFlightForSweep(r: LifecycleSweepRow): boolean {
  if (!r.worktree || !r.branch) return false
  const project = r.repo ?? projectAt(r.worktree)?.name
  return Boolean(project && landingInFlight(db(), project, r.branch))
}

function lifecycleSweepHoldReason(row: LifecycleSweepRow): string | null {
  if (row.job !== LANDING_TREE_JOB) return null
  const decision = landingTreeSweepDecision(row)
  return decision.action === 'release' ? null : decision.reason
}

function adoptSweptCheckout(row: LifecycleSweepRow, projectName: string | null, dryRun: boolean) {
  if (row.job === RELEASE_TREE_JOB) return adoptReleaseCheckout(row.record_id, dryRun)
  if (row.job !== CANON_MIRROR_JOB) return null
  const project = projectName ? projectByName(projectName) : null
  return project
    ? prepareSweptMirrorCheckout(row, project.path, dryRun)
    : { kind: 'held' as const, reason: 'mirror checkout project path is unknown' }
}

export function prepareSweptLifecycle(
  row: LifecycleSweepRow,
  projectName: string | null,
  dryRun: boolean,
) {
  const adoption = adoptSweptCheckout(row, projectName, dryRun)
  return {
    adoption,
    lifecycleHold: adoption?.kind === 'held' ? adoption.reason : lifecycleSweepHoldReason(row),
    reportHoldReason: row.job === CANON_MIRROR_JOB,
  }
}
