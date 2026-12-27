// concern: workflows
/** Pure ruling for closing one change-bound workflow step. */

import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'

export type StageExitFact = {
  met: boolean
  description: string
  remedy: string
}

export type StageExitDecision =
  | { action: 'allow' }
  | {
      action: 'refuse'
      code: 'workflow.stage-exit-unmet'
      branch: 'deferred' | 'missing-ruling' | 'missing-output' | 'stage-fact'
      message: string
    }

export function decideStageExit(input: {
  stage: LifecycleStage
  leavesStage: boolean
  outputs: readonly string[]
  answeredRuling: boolean
  requiresRuling: boolean
  rulingRemedy: string
  deferred: boolean
  fact?: StageExitFact
}): StageExitDecision {
  if (input.deferred)
    return {
      action: 'refuse',
      code: 'workflow.stage-exit-unmet',
      branch: 'deferred',
      message: 'a change-bound step closes on its stage exit fact; drop --defer',
    }
  if (input.requiresRuling && !input.answeredRuling)
    return {
      action: 'refuse',
      code: 'workflow.stage-exit-unmet',
      branch: 'missing-ruling',
      message: `the step has no answered ruling among its outputs; ${input.rulingRemedy}`,
    }
  if (!input.leavesStage || input.stage === 'plan') {
    const met = input.outputs.length > 0
    return met
      ? { action: 'allow' }
      : {
          action: 'refuse',
          code: 'workflow.stage-exit-unmet',
          branch: 'missing-output',
          message:
            'plan or review step has no agent-written output; pass --artifact <id>, then retry workflow next',
        }
  }
  if (input.fact?.met) return { action: 'allow' }
  return {
    action: 'refuse',
    code: 'workflow.stage-exit-unmet',
    branch: 'stage-fact',
    message: `${input.stage} exit is unmet: ${input.fact?.description ?? 'the stage exit fact was not established'}; ${input.fact?.remedy ?? 'complete the stage work, then retry workflow next'}`,
  }
}

export function stageExitRefusal(
  decision: Extract<StageExitDecision, { action: 'refuse' }>,
): string {
  return `${decision.message}\nrefusal: ${decision.code}`
}
