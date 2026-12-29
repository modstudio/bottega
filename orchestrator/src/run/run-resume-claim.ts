// concern: run-resume-claim
/** Prepares and restores a retained conversation branch during tree creation. */

import { assertBranchRefMayBeCreated, observeBranchRef } from '../branch/branch-ref-guard.ts'
import { checkedOutWorktree, git, gitContext } from '../git/git-environment.ts'
import type { Worktree } from '../worktree/worktree-types.ts'
import type { ResumeTreePlan } from './resume-tree.ts'

type RecreateResumeTreePlan = Extract<
  ResumeTreePlan,
  { action: 'recreate-on-branch' | 'recreate-then-restore' }
>

export function prepareResumeBranchIfNeeded(
  repoRoot: string,
  plan: RecreateResumeTreePlan | undefined,
): void {
  if (!plan) return
  if (plan.advanceFrom) {
    const holdingPath = checkedOutWorktree(repoRoot, plan.branch)
    if (holdingPath)
      throw new Error(`cannot advance branch ${plan.branch}: it is checked out at ${holdingPath}`)
    assertBranchRefMayBeCreated(repoRoot, plan.branch)
    // branch-ref-guard: assertBranchRefMayBeCreated
    git(['update-ref', `refs/heads/${plan.branch}`, plan.tip, plan.advanceFrom], repoRoot)
    return
  }
  if (plan.action !== 'recreate-on-branch') return
  if (!observeBranchRef(repoRoot, plan.branch).exactTip) {
    assertBranchRefMayBeCreated(repoRoot, plan.branch)
    // branch-ref-guard: assertBranchRefMayBeCreated
    git(
      ['update-ref', `refs/heads/${plan.branch}`, plan.tip, '0'.repeat(plan.tip.length)],
      repoRoot,
    )
  }
}

export class ClaimedTreeCleanup extends Error {
  readonly worktree: Worktree
  readonly ordinal: 'resume' | 'stopped' | 'ancestry'

  constructor(
    worktree: Worktree,
    message: string,
    ordinal: ClaimedTreeCleanup['ordinal'],
    cause?: unknown,
  ) {
    super(message, { cause })
    this.worktree = worktree
    this.ordinal = ordinal
  }

  settled(removed: boolean, detail: string, release = false): Error {
    const output = this.ordinal === 'ancestry' ? '\nincomplete worktree cleanup: ' : '; cleanup: '
    const outcome =
      this.ordinal === 'resume' && !release ? 'removed tree and kept every branch' : 'removed'
    return new Error(`${this.message}${output}${removed ? outcome : detail}`, { cause: this.cause })
  }
}

export function restoreResumeIfNeeded(
  created: Worktree,
  plan: RecreateResumeTreePlan | undefined,
  treeCreated: boolean,
): Worktree {
  if (!plan) return created
  if (treeCreated && plan.action === 'recreate-then-restore' && created.branch !== plan.branch) {
    try {
      git(['reset', '--hard', plan.tip], created.path)
    } catch {
      // The postcondition below gives one failure shape for refusal and a wrong resulting tip.
    }
  }
  const actual = gitContext(created.path, 'rev-parse', '--verify', 'HEAD^{commit}')
  if (actual !== plan.tip) {
    if (!treeCreated)
      throw new Error(
        `resumed tree postcondition failed: expected ${plan.tip}, got ${actual ?? '(unresolved)'}; kept adopted tree ${created.path}`,
      )
    throw new ClaimedTreeCleanup(
      created,
      `resumed tree postcondition failed: expected ${plan.tip}, got ${actual ?? '(unresolved)'}`,
      'resume',
    )
  }
  return { ...created, base: plan.tip }
}
