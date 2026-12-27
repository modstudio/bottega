import { expect, test } from 'bun:test'
import { planTaskComposeOpensChange } from './workflow-compose-change.ts'

test.each([
  ['feature', true],
  ['fix', true],
  ['requirements', false],
] as const)('plan-task %s mode change opening is %s', (mode, expected) => {
  expect(planTaskComposeOpensChange({ workflow: 'plan-task', mode, taskKey: 'DEV-3011' })).toBe(
    expected,
  )
})

test('other workflows and keyless plan-task compose open no change', () => {
  expect(
    planTaskComposeOpensChange({ workflow: 'ship-task', mode: 'feature', taskKey: 'DEV-1' }),
  ).toBe(false)
  expect(planTaskComposeOpensChange({ workflow: 'plan-task', mode: 'feature', taskKey: '' })).toBe(
    false,
  )
})
