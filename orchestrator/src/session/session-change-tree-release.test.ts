import { expect, test } from 'bun:test'
import { reportedSessionChangeTreeKeep } from './session-change-tree-release.ts'

test('session close-out reports a kept change tree as a safety hold with its reason', () => {
  expect(
    reportedSessionChangeTreeKeep({
      runId: 'run-1',
      detail: 'live claim: process 42',
      reportOutcome: 'kept',
    }),
  ).toEqual({
    kind: 'reported',
    items: [
      {
        item: 'run run-1 worktree',
        reason: 'live claim: process 42',
        reasonKind: 'safety-hold',
        owner: 'other',
      },
    ],
  })
  expect(
    reportedSessionChangeTreeKeep({
      runId: 'run-1',
      detail: 'released',
      reportOutcome: 'released',
    }),
  ).toBeNull()
})
