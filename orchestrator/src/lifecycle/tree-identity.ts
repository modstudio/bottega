// concern: lifecycle tree identity
/** Pure identity and adoption rulings for a change-owned writing tree. */

import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'

export type ChangeTreeIdentity = {
  path: string
  branch: string
  lockReason: string
  changeId: string
  taskKey: string
}

export type ChangeTreeProject = {
  path: string
  branchTemplate?: string
}

export type ObservedWorktree = {
  branch: string | null
  locked: boolean
  lockReason: string | null
}

export function treeIdentity(
  change: Pick<LifecycleChangeRecord, 'id' | 'taskKey' | 'epoch'>,
  project: ChangeTreeProject,
): ChangeTreeIdentity {
  const branch = (project.branchTemplate ?? 'orch/{id}')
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

export function overrideTreeBranch(
  identity: ChangeTreeIdentity,
  branch: string | null,
): ChangeTreeIdentity {
  return branch ? { ...identity, branch } : identity
}

export type AdoptDecision =
  | { kind: 'create' }
  | { kind: 'adopt'; relock: boolean }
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

export function adoptDecision(
  expected: ChangeTreeIdentity,
  observed: ObservedWorktree | null,
): AdoptDecision {
  if (!observed) return { kind: 'create' }
  if (observed.branch !== expected.branch)
    return {
      kind: 'unknown',
      reason: `expected branch ${expected.branch}, found ${observed.branch ?? 'detached HEAD'}`,
    }
  if (!observed.locked) return { kind: 'unknown', reason: 'the worktree is not locked' }
  const expectedReason = parseChangeTreeLockReason(expected.lockReason)
  const observedReason = parseChangeTreeLockReason(observed.lockReason)
  if (
    !expectedReason ||
    !observedReason ||
    observedReason.changeId !== expected.changeId ||
    observedReason.epoch > expectedReason.epoch
  )
    return {
      kind: 'unknown',
      reason: `expected lock reason ${expected.lockReason}, found ${observed.lockReason ?? 'none'}`,
    }
  return { kind: 'adopt', relock: observedReason.epoch < expectedReason.epoch }
}
