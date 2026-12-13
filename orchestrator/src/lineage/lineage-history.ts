// concern: lineage history adapter
/** Records actionable lineage outcomes in the existing monitor history tables. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { appendMonitorInvocation } from '../monitor/monitor-condition-append.ts'
import type { LineageAnswer } from './lineage-decision.ts'

type RecordedLineageCheck = LineageAnswer & { elapsedMs: number }

export type LineageHistoryDependencies = {
  append: typeof appendMonitorInvocation
  warn(message: string): void
}

const lineageHistoryDependencies: LineageHistoryDependencies = {
  append: appendMonitorInvocation,
  warn: console.warn,
}

export function recordLineageDecision(
  input: {
    evidence: string
    target: string
    kind: string
    result: RecordedLineageCheck
  },
  dependencies: LineageHistoryDependencies = lineageHistoryDependencies,
): void {
  if (input.result.answer === 'covered') return
  try {
    dependencies.append({
      conditions: [
        {
          kind: `lineage-${input.result.answer}`,
          subject: `${input.kind}:${input.evidence}->${input.target}`,
          since: null,
          ageMs: input.result.elapsedMs,
          detail: `${input.result.relation}: ${input.result.reason}`,
          action:
            input.result.answer === 'cannot-tell'
              ? input.result.establishingCommand
              : `run ${PLATFORM_SLUG} lineage check to inspect the evidence and target`,
        },
      ],
    })
  } catch (cause) {
    dependencies.warn(
      `could not record lineage ${input.result.answer} decision: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
  }
}
