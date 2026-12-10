import { expect, test } from 'bun:test'
import type { MachineSleepFact } from './machine-sleep-decision.ts'
import { machineSleepIfIdle } from './machine-sleep-run.ts'

const facts: MachineSleepFact[] = []

test('idle gate does not execute the destructive sequence for a keep verdict', async () => {
  let executed = false
  const result = await machineSleepIfIdle({
    evaluate: async () => ({
      facts,
      verdict: { verdict: 'keep', fact: 'live runs', reason: 'a run is live' },
    }),
    execute: async () => {
      executed = true
      return { status: 'deleted', snapshotId: 1 }
    },
  })

  expect(result.execution).toBeNull()
  expect(executed).toBe(false)
})

test('idle gate executes the destructive sequence only for a sleep verdict', async () => {
  const result = await machineSleepIfIdle({
    evaluate: async () => ({
      facts,
      verdict: { verdict: 'sleep', reason: 'every fact is clear' },
    }),
    execute: async () => ({ status: 'deleted', snapshotId: 30 }),
  })

  expect(result.execution).toEqual({ status: 'deleted', snapshotId: 30 })
})
