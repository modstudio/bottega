import { describe, expect, test } from 'bun:test'
import type { LifecycleStageStatus } from '../../../shared/lifecycle-stages.ts'
import { attemptTransitionAllowed } from './record-lifecycle.ts'

describe('attemptTransitionAllowed', () => {
  const allowed: [LifecycleStageStatus, LifecycleStageStatus][] = [
    ['pending', 'running'],
    ['pending', 'waiting'],
    ['pending', 'skipped'],
    ['running', 'waiting'],
    ['running', 'done'],
    ['running', 'failed'],
    ['waiting', 'running'],
    ['waiting', 'failed'],
    ['done', 'compensated'],
    ['failed', 'compensated'],
  ]

  test('allows only the declared forward transitions', () => {
    const statuses: LifecycleStageStatus[] = [
      'pending',
      'running',
      'waiting',
      'done',
      'failed',
      'skipped',
      'compensated',
    ]
    for (const from of statuses) {
      for (const to of statuses) {
        expect(attemptTransitionAllowed(from, to)).toBe(
          allowed.some(([allowedFrom, allowedTo]) => allowedFrom === from && allowedTo === to),
        )
      }
    }
  })
})
