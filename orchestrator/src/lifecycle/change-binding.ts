// concern: lifecycle change binding
/** Pure selection of the lifecycle change whose branch a caller will check out. */

import {
  type LifecycleChangeRecord,
  numberedFlowBranch,
  type RecordedChangeBranches,
} from '../../../shared/lifecycle-contract.ts'
import { type ChangeTreeIdentity, type ChangeTreeProject, treeIdentity } from './tree-identity.ts'

export type ChangeBindingRequest = { kind: 'fresh' } | { kind: 'existing'; branch: string }

export type ChangeBinding = {
  change: LifecycleChangeRecord | null
  branch: string | null
}

function changeBranch(
  change: LifecycleChangeRecord,
  project: ChangeTreeProject,
  recordedBranch: string | null,
): string {
  return recordedBranch ?? treeIdentity(change, project).branch
}

export function boundTreeIdentity(
  change: LifecycleChangeRecord,
  project: ChangeTreeProject,
  branch: string | null,
): ChangeTreeIdentity {
  const derived = treeIdentity(change, project)
  return { ...derived, branch: branch ?? derived.branch }
}

export function selectChangeBinding(
  changes: readonly LifecycleChangeRecord[],
  project: ChangeTreeProject,
  recordedBranches: RecordedChangeBranches,
  request: ChangeBindingRequest,
  branchExists: (branch: string) => boolean,
): ChangeBinding {
  const open = changes.filter((change) => change.outcome === null)
  const branchOf = (change: LifecycleChangeRecord) =>
    changeBranch(change, project, recordedBranches.get(change.id) ?? null)
  const change =
    request.kind === 'fresh'
      ? open
          .filter((candidate) => !branchExists(branchOf(candidate)))
          .sort((left, right) => right.attempt - left.attempt)[0]
      : open.find((candidate) => {
          const recorded = branchOf(candidate)
          if (recorded === request.branch) return true
          return (
            candidate.number !== null &&
            candidate.taskKey !== null &&
            recorded === numberedFlowBranch(candidate.number, candidate.id) &&
            treeIdentity(candidate, project).branch === request.branch
          )
        })
  return {
    change: change ?? null,
    branch: change ? branchOf(change) : request.kind === 'existing' ? request.branch : null,
  }
}
