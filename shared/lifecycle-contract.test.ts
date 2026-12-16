import { describe, expect, test } from 'bun:test'
import { attemptTransitionAllowed } from './lifecycle-contract.ts'
import { LIFECYCLE_STAGE_STATUSES } from './lifecycle-stages.ts'

describe('attemptTransitionAllowed', () => {
  test('allows only the lifecycle stage state-machine edges', () => {
    const allowed = LIFECYCLE_STAGE_STATUSES.flatMap((from) =>
      LIFECYCLE_STAGE_STATUSES.filter((to) => attemptTransitionAllowed(from, to)).map(
        (to) => `${from}:${to}`,
      ),
    )
    expect(allowed).toEqual([
      'pending:running',
      'pending:waiting',
      'pending:skipped',
      'running:waiting',
      'running:done',
      'running:failed',
      'waiting:running',
      'waiting:failed',
      'done:compensated',
      'failed:compensated',
    ])
  })
})
