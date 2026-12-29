// concern: mirror checkout facts and sweep preparation
import { existsSync } from 'node:fs'
import { inspectCheckout } from '../../../shared/git.ts'
import { git } from '../git/git-environment.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { CANON_MIRROR_JOB, canonMirrorPublicationBranch } from '../run/synthetic-lifecycle-job.ts'
import { adoptSystemCheckout } from '../system-checkout/system-checkout.ts'
import { cleanRunTree, ORCH_RUN_MARKER } from '../worktree/worktree-attribution.ts'
import { decideLeftoverDisposition, leftoverDispositionMessage } from './canon-mirror-leftover.ts'

function mirrorCheckoutState(path: string) {
  const { cleanliness, untracked } = inspectCheckout(path)
  const trackedDirty = cleanliness === 'dirty'
  const dirty =
    cleanliness === 'indeterminate'
      ? cleanliness
      : trackedDirty || untracked.some((file) => file !== ORCH_RUN_MARKER)
  return { dirty, trackedDirty }
}

export function mirrorCheckoutDirty(path: string): boolean | 'indeterminate' {
  return mirrorCheckoutState(path).dirty
}

export function prepareSweptMirrorCheckout(
  run: {
    record_id: string
    worktree: string | null
    launch_key: string | null
    base_commit: string | null
  },
  repoRoot: string,
  dryRun: boolean,
): ReturnType<typeof adoptSystemCheckout> {
  const path = run.worktree
  if (!path) return { kind: 'ready' }
  const prepare = (): ReturnType<typeof adoptSystemCheckout> => {
    if (!existsSync(path)) return { kind: 'ready' }
    const adoption = adoptSystemCheckout(
      run.record_id,
      CANON_MIRROR_JOB,
      dryRun,
      CANON_MIRROR_JOB,
      repoRoot,
    )
    if (adoption.kind === 'held') return adoption
    const branch = canonMirrorPublicationBranch(CANON_MIRROR_JOB, run.launch_key)
    if (!branch || !run.base_commit)
      return {
        kind: 'held',
        reason: 'mirror checkout has no recorded publication key or base commit',
      }
    const { dirty, trackedDirty } = mirrorCheckoutState(path)
    const unpushedCommitCount = Number(
      git(['rev-list', '--count', 'HEAD', '--not', run.base_commit, '--remotes'], path),
    )
    const disposition = decideLeftoverDisposition({ dirty, unpushedCommitCount, dryRun: false })
    if (disposition.action === 'refuse') {
      return {
        kind: 'held',
        reason: leftoverDispositionMessage(disposition, { path, branch, unpushedCommitCount })!,
      }
    }
    if (disposition.action === 'reclaim' && !dryRun) {
      if (trackedDirty)
        git(['restore', '--source', 'HEAD', '--staged', '--worktree', '--', ':/'], path)
      cleanRunTree(path)
    }
    return adoption
  }
  try {
    return dryRun ? prepare() : withWorktreeCreateLock(repoRoot, prepare)
  } catch (cause) {
    return { kind: 'held', reason: cause instanceof Error ? cause.message : String(cause) }
  }
}
