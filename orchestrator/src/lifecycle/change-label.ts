// concern: human-readable lifecycle change names

import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'

export function changeLabel(
  change: Pick<LifecycleChangeRecord, 'taskKey' | 'number'>,
  bareKey = false,
): string {
  return change.taskKey === null
    ? `flow ${change.number}`
    : bareKey
      ? change.taskKey
      : `change ${change.taskKey}`
}
