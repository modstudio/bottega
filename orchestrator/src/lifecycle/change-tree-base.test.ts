import { expect, test } from 'bun:test'
import { changeTreeBaseDecision } from './change-tree-base.ts'

test('an explicit base wins and a registered main caller otherwise uses remote landing', () => {
  expect(
    changeTreeBaseDecision({
      explicitBase: 'review-tip',
      callerIsRegisteredMain: true,
      landingBranch: 'main',
    }),
  ).toEqual({ kind: 'explicit', base: 'review-tip' })
  expect(changeTreeBaseDecision({ callerIsRegisteredMain: true, landingBranch: 'main' })).toEqual({
    kind: 'remote-landing',
    base: 'origin/main',
    remote: 'origin',
    landing: 'main',
  })
  expect(changeTreeBaseDecision({ callerIsRegisteredMain: false, landingBranch: 'main' })).toEqual({
    kind: 'caller-head',
  })
})
