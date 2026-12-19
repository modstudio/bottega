// concern: lifecycle change binding
/** Pure selection of the lifecycle change whose branch a caller will check out. */

import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'

export type ChangeBindingRequest = { kind: 'fresh' } | { kind: 'existing'; branch: string }

export type ChangeBinding = {
  change: LifecycleChangeRecord | null
  branchOverride: string | null
}

export function selectChangeBinding(
  changes: readonly LifecycleChangeRecord[],
  deriveBranch: (change: LifecycleChangeRecord) => string,
  request: ChangeBindingRequest,
  branchExists: (change: LifecycleChangeRecord) => boolean,
): ChangeBinding {
  const open = changes.filter((change) => change.outcome === null)
  const change =
    request.kind === 'fresh'
      ? open
          .filter((candidate) => !branchExists(candidate))
          .sort((left, right) => right.attempt - left.attempt)[0]
      : open.find((candidate) => deriveBranch(candidate) === request.branch)
  return {
    change: change ?? null,
    branchOverride: request.kind === 'existing' && !change ? request.branch : null,
  }
}
