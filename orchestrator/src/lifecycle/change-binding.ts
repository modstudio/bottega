// concern: lifecycle change binding
/** Pure selection of the lifecycle change whose branch a caller will check out. */

import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import {
  treeIdentity,
  type ChangeTreeIdentity,
  type ChangeTreeProject,
} from './tree-identity.ts'

export type ChangeBindingRequest = { kind: 'fresh' } | { kind: 'existing'; branch: string }

export type ChangeBinding = {
  change: LifecycleChangeRecord | null
  branchOverride: string | null
}

export type RecordedChangeBranches = ReadonlyMap<LifecycleChangeRecord['id'], string | null>

export function changeBranch(
  change: LifecycleChangeRecord,
  deriveBranch: (change: LifecycleChangeRecord) => string,
  recordedBranch: string | null,
): string {
  return recordedBranch ?? deriveBranch(change)
}

export function boundTreeIdentity(
  change: LifecycleChangeRecord,
  project: ChangeTreeProject,
  recordedBranch: string | null,
  branchOverride: string | null,
): ChangeTreeIdentity {
  const derived = treeIdentity(change, project)
  return { ...derived, branch: recordedBranch ?? branchOverride ?? derived.branch }
}

export function selectChangeBinding(
  changes: readonly LifecycleChangeRecord[],
  deriveBranch: (change: LifecycleChangeRecord) => string,
  recordedBranches: RecordedChangeBranches,
  request: ChangeBindingRequest,
  branchExists: (branch: string) => boolean,
): ChangeBinding {
  const open = changes.filter((change) => change.outcome === null)
  const branchOf = (change: LifecycleChangeRecord) =>
    changeBranch(change, deriveBranch, recordedBranches.get(change.id) ?? null)
  const change =
    request.kind === 'fresh'
      ? open
          .filter((candidate) => !branchExists(branchOf(candidate)))
          .sort((left, right) => right.attempt - left.attempt)[0]
      : open.find((candidate) => branchOf(candidate) === request.branch)
  return {
    change: change ?? null,
    branchOverride: request.kind === 'existing' && !change ? request.branch : null,
  }
}
