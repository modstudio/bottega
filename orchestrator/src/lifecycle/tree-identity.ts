// concern: lifecycle tree identity
/** Pure identity and adoption rulings for a change-owned writing tree. */

import { join } from 'node:path'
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
    lockReason: `bottega ${change.id} e${change.epoch}`,
    changeId: change.id,
    taskKey: change.taskKey,
  }
}

export type AdoptDecision =
  | { kind: 'create' }
  | { kind: 'adopt' }
  | { kind: 'unknown'; reason: string }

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
  if (!observed.locked)
    return { kind: 'unknown', reason: 'the worktree is not locked' }
  if (observed.lockReason !== expected.lockReason)
    return {
      kind: 'unknown',
      reason: `expected lock reason ${expected.lockReason}, found ${observed.lockReason ?? 'none'}`,
    }
  return { kind: 'adopt' }
}
