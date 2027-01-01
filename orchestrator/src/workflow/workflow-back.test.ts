import { expect, test } from 'bun:test'
import type { LifecycleAttemptRecord } from '../../../shared/lifecycle-contract.ts'
import type { FlowCursorRow } from './flow-cursor-row.ts'
import { backTarget } from './workflow-back.ts'

const steps = [
  { slug: 'implement', lifecycle: 'implement' },
  { slug: 'merge', lifecycle: 'land' },
  { slug: 'judge' },
  { slug: 'close' },
]
const row = {
  definition: { steps },
  ordinal: 3,
  closed: JSON.stringify(steps.slice(0, 3).map(({ slug }, i) => ({ n: i + 1, slug }))),
  project: 'fixture',
  id: 3,
} as unknown as FlowCursorRow
const landed = [{ stage: 'land', status: 'done' } as LifecycleAttemptRecord]

test('only an eligible return across the landing opens a new round', () => {
  expect(backTarget(row, 'implement', [])).toEqual({ ordinal: 0, round: false })
  expect(backTarget(row, 'implement', landed)).toEqual({ ordinal: 0, round: true })
  expect(backTarget(row, 'merge', landed)).toEqual({ ordinal: 1, round: true })
  expect(backTarget(row, 'judge', landed)).toEqual({ ordinal: 2, round: false })
  expect(() => backTarget(row, 'close', landed)).toThrow('already at that step')
})
