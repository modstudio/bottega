// concern: detached system checkout lifecycle
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { closeOutRun, closeOutRunPrepared } from '../close/close-out.ts'
import type { CloseOutPreparation } from '../close/close-out-preparation.ts'
import { db } from '../database/db.ts'
import { git, gitToplevel, repoRootOf } from '../git/git-environment.ts'
import { withWorktreeCreateLock } from '../project/project-lock.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { readWorktreeMarker } from '../worktree/worktree-attribution.ts'
import { attributeWorktree } from '../worktree/worktree-create.ts'
import { observedChangeWorktree } from '../worktree/worktree-inventory.ts'
import type { Worktree } from '../worktree/worktree-types.ts'

const lockReason = (job: string, id: string) => `${PLATFORM_SLUG} ${job} ${id}`

export function createSystemCheckout(
  tree: Worktree,
  id: string,
  job: string,
  relativePaths = false,
): void {
  withWorktreeCreateLock(tree.repoRoot, () => {
    mkdirSync(dirname(tree.path), { recursive: true })
    git(
      [
        'worktree',
        'add',
        '--lock',
        '--reason',
        lockReason(job, id),
        ...(relativePaths ? ['--relative-paths'] : []),
        '--detach',
        tree.path,
        tree.base,
      ],
      tree.repoRoot,
    )
    attributeWorktree(tree, id, undefined, false)
    git(['worktree', 'unlock', tree.path], tree.repoRoot)
  })
}

type SystemCheckoutAdoption =
  | { kind: 'ready' }
  | { kind: 'held'; reason: string }
  | { kind: 'would-adopt'; path: string }

const adoptionHeld = (reason: string): SystemCheckoutAdoption => ({ kind: 'held', reason })

/** Complete attribution of a dead system checkout's creation lock before ordinary close-out. */
export function adoptSystemCheckout(
  id: string,
  job: string,
  dryRun: boolean,
  lockLabel = job,
  repoRoot?: string,
): SystemCheckoutAdoption {
  const row = db()
    .query<
      {
        job: string
        status: string
        cwd: string
        worktree: string | null
        worktree_source: Worktree['source'] | null
        base_commit: string | null
      },
      [string]
    >('SELECT job,status,cwd,worktree,base_commit,worktree_source FROM run WHERE record_id=?')
    .get(id)
  if (!row || row.job !== job || !TERMINAL_RUN_STATUS_SET.has(row.status))
    return adoptionHeld(`the ${lockLabel} row is not terminal`)
  const path = row.worktree
  if (!path || !existsSync(path)) return { kind: 'ready' }
  const cwd = repoRoot ?? row.cwd
  try {
    const adopt = (): SystemCheckoutAdoption => {
      const marker = readWorktreeMarker(path)
      const registration = observedChangeWorktree(
        git(['worktree', 'list', '--porcelain', '-z'], cwd),
        path,
      )
      if (!registration) return adoptionHeld(`Git does not register ${path} in ${cwd}`)
      const marked =
        marker.state === 'present' && marker.runRecordId === id && marker.repoRoot === cwd
      if (marked && !registration.locked) return { kind: 'ready' }
      if (marker.state !== 'absent' && !marked)
        return adoptionHeld(`worktree marker at ${path} does not name this ${lockLabel}`)
      if (registration.lockReason !== lockReason(lockLabel, id))
        return adoptionHeld(
          `expected Git lock reason ${lockReason(lockLabel, id)}, found ${registration.lockReason ?? 'none'}`,
        )
      if (gitToplevel(path) !== realpathSync(path) || repoRootOf(path) !== realpathSync(cwd))
        return adoptionHeld(
          `worktree ${path} does not resolve to its registered repository and checkout root`,
        )
      const commit = git(['rev-parse', '--verify', 'HEAD'], path)
      if (registration.branch !== null || !row.base_commit || commit !== row.base_commit)
        return adoptionHeld(
          `worktree ${path} is not detached at the recorded commit ${row.base_commit}`,
        )
      if (dryRun) return { kind: 'would-adopt', path }
      if (!marked) {
        git(['restore', '--source', commit, '--staged', '--worktree', '--', ':/'], path)
        attributeWorktree(
          {
            path,
            branch: '',
            base: commit,
            repoRoot: cwd,
            source: row.worktree_source ?? undefined,
            mintedBranch: null,
          },
          id,
          undefined,
          false,
        )
      }
      git(['worktree', 'unlock', path], cwd)
      return { kind: 'ready' }
    }
    return dryRun ? adopt() : withWorktreeCreateLock(cwd, adopt)
  } catch (cause) {
    return adoptionHeld(cause instanceof Error ? cause.message : String(cause))
  }
}

type RemovalOptions = Parameters<typeof closeOutRun>[1]

export function removeSystemCheckout(
  id: string,
  options: RemovalOptions,
  preparation: CloseOutPreparation,
): ReturnType<typeof closeOutRunPrepared>
export function removeSystemCheckout(
  id: string,
  options: RemovalOptions,
): ReturnType<typeof closeOutRun>
export function removeSystemCheckout(
  id: string,
  options: RemovalOptions,
  preparation?: CloseOutPreparation,
): ReturnType<typeof closeOutRunPrepared> | ReturnType<typeof closeOutRun> {
  return preparation ? closeOutRunPrepared(id, options, preparation) : closeOutRun(id, options)
}
