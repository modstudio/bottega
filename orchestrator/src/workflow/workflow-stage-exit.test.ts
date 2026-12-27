import { describe, expect, test } from 'bun:test'
import { decideStageExit } from './workflow-stage-exit.ts'

describe('decideStageExit', () => {
  for (const stage of ['open', 'review', 'close'] as const) {
    test(`${stage} uses its gathered exit fact when leaving the stage`, () => {
      expect(
        decideStageExit({
          stage,
          leavesStage: true,
          outputs: [],
          answeredRuling: false,
          requiresRuling: false,
          rulingRemedy: 'answer, then retry',
          deferred: false,
          fact: { met: true, description: `${stage} met`, remedy: 'retry' },
        }),
      ).toEqual({ action: 'allow' })
      expect(
        decideStageExit({
          stage,
          leavesStage: true,
          outputs: [],
          answeredRuling: false,
          requiresRuling: false,
          rulingRemedy: 'answer, then retry',
          deferred: false,
          fact: { met: false, description: `${stage} missing`, remedy: 'retry workflow next' },
        }),
      ).toMatchObject({ action: 'refuse', code: 'workflow.stage-exit-unmet' })
    })
  }

  test('plan is decided from agent-written output even when leaving the stage', () => {
    const base = {
      stage: 'plan' as const,
      leavesStage: true,
      answeredRuling: false,
      requiresRuling: false,
      rulingRemedy: 'answer, then retry',
      deferred: false,
    }
    expect(decideStageExit({ ...base, outputs: [] }).action).toBe('refuse')
    expect(decideStageExit({ ...base, outputs: ['doc:plan'] })).toEqual({ action: 'allow' })
  })

  test('an intra-stage judgment closes only with an output', () => {
    const base = {
      stage: 'plan' as const,
      leavesStage: false,
      answeredRuling: false,
      requiresRuling: false,
      rulingRemedy: 'answer, then retry',
      deferred: false,
    }
    expect(decideStageExit({ ...base, outputs: [] }).action).toBe('refuse')
    expect(decideStageExit({ ...base, outputs: ['doc:one'] })).toEqual({ action: 'allow' })
  })

  test('a required ruling applies both within and when leaving the stage', () => {
    for (const leavesStage of [false, true]) {
      const base = {
        stage: 'review' as const,
        leavesStage,
        outputs: ['doc:one'],
        requiresRuling: true,
        rulingRemedy: 'answer, then retry',
        deferred: false,
        fact: { met: true, description: 'review admitted', remedy: '' },
      }
      expect(decideStageExit({ ...base, answeredRuling: false })).toMatchObject({
        action: 'refuse',
        code: 'workflow.stage-exit-unmet',
      })
      expect(decideStageExit({ ...base, answeredRuling: true })).toEqual({ action: 'allow' })
    }
  })
})
