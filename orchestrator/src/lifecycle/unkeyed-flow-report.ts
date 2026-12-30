// concern: reporting an unkeyed flow left for the flow engine
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'

export type OrphanReport = { changeId: string; changeKey: string; kind: string; reason: string }

export function unkeyedFlowReport(
  change: Pick<LifecycleChangeRecord, 'id' | 'number'>,
): OrphanReport {
  return {
    changeId: change.id,
    changeKey: `flow ${change.number}`,
    kind: 'keep',
    reason: 'has no task and is kept for the flow engine',
  }
}
