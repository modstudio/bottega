// concern: workflows
/** Pure ruling for closing one change-bound workflow step. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'

export type StageExitFact = {
  met: boolean
  description: string
  remedy: string
}

export type StageExitDecision =
  | { action: 'allow' }
  | { action: 'refuse'; code: 'workflow.stage-exit-unmet'; message: string }

export function decideStageExit(input: {
  stage: LifecycleStage
  leavesStage: boolean
  outputs: readonly string[]
  answeredRuling: boolean
  requiresRuling: boolean
  deferred: boolean
  fact?: StageExitFact
}): StageExitDecision {
  if (input.deferred)
    return {
      action: 'refuse',
      code: 'workflow.stage-exit-unmet',
      message: 'a change-bound step closes on its stage exit fact; drop --defer',
    }
  if (input.requiresRuling && !input.answeredRuling)
    return {
      action: 'refuse',
      code: 'workflow.stage-exit-unmet',
      message: `the step has no answered ruling among its outputs; answer the question (${PLATFORM_SLUG} question answer <id> or ${PLATFORM_SLUG} workflow await), then retry workflow next`,
    }
  if (!input.leavesStage) {
    const met = input.outputs.length > 0
    return met
      ? { action: 'allow' }
      : {
          action: 'refuse',
          code: 'workflow.stage-exit-unmet',
          message:
            'plan or review step has no agent-written output; pass --artifact <id>, then retry workflow next',
        }
  }
  if (input.fact?.met) return { action: 'allow' }
  return {
    action: 'refuse',
    code: 'workflow.stage-exit-unmet',
    message: `${input.stage} exit is unmet: ${input.fact?.description ?? 'the stage exit fact was not established'}; ${input.fact?.remedy ?? 'complete the stage work, then retry workflow next'}`,
  }
}

export function stageExitRefusal(
  decision: Extract<StageExitDecision, { action: 'refuse' }>,
): string {
  return `${decision.message}\nrefusal: ${decision.code}`
}
