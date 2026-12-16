import { describe, expect, test } from 'bun:test'
import { adoptDecision, treeIdentity } from './tree-identity.ts'

const expected = treeIdentity(
  { id: '01990000-0000-7000-8000-000000002908', taskKey: 'DEV-2908', epoch: 3 },
  { path: '/projects/bottega', branchTemplate: '{key}-orch-{id}' },
)

describe('treeIdentity', () => {
  test('derives every tree handle from the lifecycle change', () => {
    expect(expected).toEqual({
      path: '/projects/bottega/.claude/worktrees/orch-01990000-0000-7000-8000-000000002908',
      branch: 'DEV-2908-orch-01990000-0000-7000-8000-000000002908',
      lockReason: 'bottega 01990000-0000-7000-8000-000000002908 e3',
      changeId: '01990000-0000-7000-8000-000000002908',
      taskKey: 'DEV-2908',
    })
  })
})

describe('adoptDecision', () => {
  test('creates when the path is absent and adopts only the matching locked tree', () => {
    expect(adoptDecision(expected, null)).toEqual({ kind: 'create' })
    expect(
      adoptDecision(expected, {
        branch: expected.branch,
        locked: true,
        lockReason: expected.lockReason,
      }),
    ).toEqual({ kind: 'adopt' })
  })

  test.each([
    [{ branch: 'other', locked: true, lockReason: expected.lockReason }, 'expected branch'],
    [{ branch: expected.branch, locked: false, lockReason: null }, 'not locked'],
    [{ branch: expected.branch, locked: true, lockReason: 'other' }, 'expected lock reason'],
  ] as const)('refuses an unknown existing tree %#', (observed, reason) => {
    expect(adoptDecision(expected, observed)).toEqual({
      kind: 'unknown',
      reason: expect.stringContaining(reason),
    })
  })
})
