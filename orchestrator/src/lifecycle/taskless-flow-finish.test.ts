import { expect, test } from 'bun:test'
import { tasklessFlowFinish } from './taskless-flow-finish.ts'

const first = '2026-12-01T00:00:00Z'
const last = '2026-12-02T00:00:00Z'
const now = Date.parse(last)
const done = { stage: 'explore', status: 'done', endedAt: last } as const
const failed = { ...done, status: 'failed', endedAt: first } as const

test.each([
  ['never started', [], null, 'abandoned'],
  ['live lease', [], '2026-12-03T00:00:00Z', 'keep'],
  ['expired lease', [], last, 'abandoned'],
  ['done ended last', [done, failed], null, 'done'],
  [
    'failed ended last',
    [
      { ...failed, endedAt: last },
      { ...done, endedAt: first },
    ],
    null,
    'abandoned',
  ],
  ['running', [done, { ...done, status: 'running', endedAt: null }], null, 'keep'],
  ['waiting', [done, { ...done, status: 'waiting', endedAt: null }], null, 'keep'],
  ['skipped', [{ ...done, status: 'skipped' }], null, 'keep'],
  ['compensated', [{ ...done, status: 'compensated' }], null, 'keep'],
  ['maintenance', [done, { ...done, stage: 'clean', status: 'waiting' }], null, 'done'],
] as const)('%s', (_label, attempts, leaseUntil, result) => {
  const decision = tasklessFlowFinish(attempts, { ownerSession: 'holder', leaseUntil }, now)
  expect(decision.kind === 'close' ? decision.outcome : decision.kind).toBe(result)
})
