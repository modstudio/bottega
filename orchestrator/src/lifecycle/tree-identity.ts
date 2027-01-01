// concern: lifecycle tree identity
/** Pure identity and adoption rulings for a change-owned writing tree. */

import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { numberedFlowBranch } from '../../../shared/lifecycle-contract.ts'
import { changeLabel } from './change-label.ts'

export type ChangeTreeIdentity = {
  path: string
  branch: string
  lockReason: string
  changeId: string
  taskKey: string | null
}

export type ChangeTreeProject = {
  path: string
  branchTemplate?: string
}

export type ObservedWorktree = {
  branch: string | null
  head?: string | null
  locked: boolean
  lockReason: string | null
}

export function treeIdentity(
  change:
    | (Pick<KeyedLifecycleChangeRecord, 'id' | 'taskKey' | 'epoch'> & { number?: number | null })
    | Pick<LifecycleChangeRecord, 'id' | 'taskKey' | 'epoch' | 'number'>,
  project: ChangeTreeProject,
): ChangeTreeIdentity {
  if (change.taskKey === null && change.number == null)
    throw new Error(
      `${changeLabel({ taskKey: change.taskKey, number: change.number ?? null })} has no task; run ${PLATFORM_SLUG} change show ${change.id}`,
    )
  const branch =
    change.taskKey === null
      ? numberedFlowBranch(change.number!, change.id)
      : (project.branchTemplate ?? 'orch/{id}')
          .replaceAll('{id}', change.id)
          .replaceAll('{key}', change.taskKey)
  return {
    path: join(project.path, '.claude', 'worktrees', `orch-${change.id}`),
    branch,
    lockReason: `${PLATFORM_SLUG} ${change.id} e${change.epoch}`,
    changeId: change.id,
    taskKey: change.taskKey,
  }
}

export type AdoptDecision =
  | { kind: 'create' }
  | { kind: 'adopt'; relock: boolean; reattach?: true }
  | { kind: 'unknown'; reason: string }

export type ChangeTreeLockReason = { changeId: string; epoch: number }

export function parseChangeTreeLockReason(reason: string | null): ChangeTreeLockReason | null {
  const prefix = `${PLATFORM_SLUG} `
  const match = reason?.startsWith(prefix)
    ? reason.slice(prefix.length).match(/^(\S+) e(\d+)$/)
    : null
  if (!match) return null
  const epoch = Number(match[2])
  if (!Number.isSafeInteger(epoch)) return null
  return { changeId: match[1]!, epoch }
}

function ownedLock(
  expected: ChangeTreeIdentity,
  observed: Pick<ObservedWorktree, 'locked' | 'lockReason'>,
): { relock: boolean } | null {
  if (!observed.locked) return null
  const expectedReason = parseChangeTreeLockReason(expected.lockReason)
  const observedReason = parseChangeTreeLockReason(observed.lockReason)
  if (
    !expectedReason ||
    !observedReason ||
    observedReason.changeId !== expected.changeId ||
    observedReason.epoch > expectedReason.epoch
  )
    return null
  return { relock: observedReason.epoch < expectedReason.epoch }
}

export function ownsChangeTreeLock(
  expected: ChangeTreeIdentity,
  observed: Pick<ObservedWorktree, 'locked' | 'lockReason'>,
): boolean {
  return ownedLock(expected, observed) !== null
}

export function adoptDecision(
  expected: ChangeTreeIdentity,
  observed: ObservedWorktree | null,
  branch?: { tip: string | null; checkedOut: boolean },
): AdoptDecision {
  if (!observed) return { kind: 'create' }
  const mismatch = {
    kind: 'unknown' as const,
    reason: `expected branch ${expected.branch}, found ${observed.branch ?? 'detached HEAD'}`,
  }
  const detached = observed.branch === null
  if (observed.branch !== expected.branch && (!detached || !branch)) return mismatch
  if (!observed.locked)
    return detached ? mismatch : { kind: 'unknown', reason: 'the worktree is not locked' }
  const lock = ownedLock(expected, observed)
  if (!lock)
    return detached
      ? mismatch
      : {
          kind: 'unknown',
          reason: `expected lock reason ${expected.lockReason}, found ${observed.lockReason ?? 'none'}`,
        }
  const { relock } = lock
  if (!detached) return { kind: 'adopt', relock }
  if (!branch?.tip || !observed.head || observed.head !== branch.tip)
    return {
      kind: 'unknown',
      reason: `${mismatch.reason} at ${observed.head ?? 'unknown commit'}, branch tip ${branch?.tip ?? 'unavailable'}`,
    }
  if (branch.checkedOut)
    return {
      kind: 'unknown',
      reason: `${mismatch.reason}; the branch is checked out in another worktree`,
    }
  return { kind: 'adopt', relock, reattach: true }
}
