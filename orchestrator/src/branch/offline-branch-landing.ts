// concern: offline-branch-landing
/** Observes the local facts consumed by the branch landing classifier without consulting GitHub. */

import type { Database } from 'bun:sqlite'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { BoundExceededError } from '../../../shared/call-budgets.ts'
import { db } from '../database/db.ts'
import { targetGitEnvironment } from '../git/git-environment.ts'
import { isAncestor } from '../lineage/lineage-git.ts'
import type { Project } from '../project/projects.ts'
import { projects } from '../project/projects.ts'
import { readBranchLandingRecords } from './branch-landing-records.ts'
import {
  type BranchLandingRecord,
  decideBranchState,
  findRecordedBranchLanding,
  type PatchEquivalentForm,
} from './branch-state.ts'
import { resolveLandingTrunkTip } from './branch-trunk-tip.ts'

export type OfflineBranchLandingCandidate = {
  projectId: string
  project: string
  branch: string
}

export type OfflineBranchLandingObservation = OfflineBranchLandingCandidate & {
  branchExists: boolean
  landed: boolean
}

function git(cwd: string, ...args: string[]): string {
  const process = startBoundedSync(['git', ...args], {
    budget: 'git-plumbing',
    cwd,
    env: targetGitEnvironment(cwd),
  })
  if (process.exitCode !== 0) {
    throw new Error(process.stderr.trim() || `git ${args.join(' ')} failed`)
  }
  return process.stdout.trim()
}

function localBranches(project: Project): Map<string, string> {
  const output = git(
    project.path,
    'for-each-ref',
    '--format=%(refname:short)%09%(objectname)',
    'refs/heads',
  )
  return new Map(
    output
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [branch, tip, ...extra] = line.split('\t')
        if (!branch || !tip || extra.length) {
          throw new Error(`git for-each-ref returned an unexpected row: ${line}`)
        }
        return [branch, tip]
      }),
  )
}

function recordedLandings(database: Database): BranchLandingRecord[] {
  return readBranchLandingRecords(database)
}

function classifyExistingBranch(input: {
  candidate: OfflineBranchLandingCandidate
  project: Project
  tip: string
  trunkTip: string
  records: readonly BranchLandingRecord[]
}): OfflineBranchLandingObservation {
  const { candidate, project, tip, trunkTip } = input
  const recordedLanding = findRecordedBranchLanding(input.records, project.name, candidate.branch)
  const commitsNotOnTrunk = Number(git(project.path, 'rev-list', '--count', tip, '--not', trunkTip))
  if (!Number.isSafeInteger(commitsNotOnTrunk) || commitsNotOnTrunk < 0) {
    throw new Error(`git rev-list returned an invalid commit count for ${candidate.branch}`)
  }
  let patchEquivalent: PatchEquivalentForm | null = null
  if (commitsNotOnTrunk > 0 && recordedLanding?.tip !== tip) {
    const cherry = git(project.path, 'cherry', trunkTip, tip)
    patchEquivalent = cherry.split('\n').some((line) => line.startsWith('+ ')) ? null : 'individual'
  }
  const state = decideBranchState({
    branch: candidate.branch,
    tip,
    mergedPullRequests: [],
    mergedPullRequestsTruncated: false,
    commitsNotOnTrunk,
    patchEquivalent,
    pullRequestCommitCheck: null,
    recordedLanding,
    containingBranch: null,
    laterTurnBranches: [],
    superseded: false,
    targetedPullRequests: null,
  })
  return {
    ...candidate,
    branchExists: true,
    landed: state.state === 'landed' || state.state === 'empty',
  }
}

function observeProject(
  project: Project,
  candidates: readonly OfflineBranchLandingCandidate[],
  records: readonly BranchLandingRecord[],
): OfflineBranchLandingObservation[] {
  const trunk = project.settings.trunk?.trim()
  if (!trunk) return []
  const branches = localBranches(project)
  const trunkTip = resolveLandingTrunkTip(
    trunk,
    (args) => git(project.path, ...args),
    (ancestor, descendant) => isAncestor(project.path, ancestor, descendant),
  )
  return candidates.flatMap((candidate) => {
    const tip = branches.get(candidate.branch)
    if (!tip) return [{ ...candidate, branchExists: false, landed: false }]
    try {
      return [classifyExistingBranch({ candidate, project, tip, trunkTip, records })]
    } catch (error) {
      if (error instanceof BoundExceededError) throw error
      return []
    }
  })
}

/** Batch local ref reads by project and omit observations that local Git cannot establish. */
export function offlineBranchLandingObservations(
  candidates: readonly OfflineBranchLandingCandidate[],
  database: Database = db(),
): OfflineBranchLandingObservation[] {
  const registered = [...projects(undefined, database), ...projects({ retired: true }, database)]
  const selected = new Map(registered.map((project) => [project.recordId, project]))
  const records = recordedLandings(database)
  return [...Map.groupBy(candidates, (candidate) => candidate.projectId)].flatMap(
    ([projectId, projectCandidates]) => {
      const project = selected.get(projectId)
      if (!project) return []
      try {
        return observeProject(project, projectCandidates, records)
      } catch (error) {
        if (error instanceof BoundExceededError) throw error
        return []
      }
    },
  )
}
