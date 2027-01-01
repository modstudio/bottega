import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { adoptDecision, parseChangeTreeLockReason, treeIdentity } from './tree-identity.ts'

const expected = treeIdentity(
  { id: '01990000-0000-7000-8000-000000002908', taskKey: 'DEV-2908', epoch: 3 },
  { path: '/projects/demo', branchTemplate: '{key}-orch-{id}' },
)

describe('treeIdentity', () => {
  test('derives every tree handle from the lifecycle change', () => {
    expect(expected).toEqual({
      path: '/projects/demo/.claude/worktrees/orch-01990000-0000-7000-8000-000000002908',
      branch: 'DEV-2908-orch-01990000-0000-7000-8000-000000002908',
      lockReason: `${PLATFORM_SLUG} 01990000-0000-7000-8000-000000002908 e3`,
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
    ).toEqual({ kind: 'adopt', relock: false })
  })

  test('adopts an older epoch for this change and requires it to be re-locked', () => {
    expect(
      adoptDecision(expected, {
        branch: expected.branch,
        locked: true,
        lockReason: expected.lockReason.replace(/e\d+$/, 'e2'),
      }),
    ).toEqual({ kind: 'adopt', relock: true })
  })

  test.each([
    [{ branch: 'other', locked: true, lockReason: expected.lockReason }, 'expected branch'],
    [{ branch: expected.branch, locked: false, lockReason: null }, 'not locked'],
    [{ branch: expected.branch, locked: true, lockReason: 'other' }, 'expected lock reason'],
    [
      {
        branch: expected.branch,
        locked: true,
        lockReason: expected.lockReason.replace(/e\d+$/, 'e4'),
      },
      'expected lock reason',
    ],
    [
      { branch: expected.branch, locked: true, lockReason: `${PLATFORM_SLUG} another-change e2` },
      'expected lock reason',
    ],
  ] as const)('refuses an unknown existing tree %#', (observed, reason) => {
    expect(adoptDecision(expected, observed)).toEqual({
      kind: 'unknown',
      reason: expect.stringContaining(reason),
    })
  })
})

describe('parseChangeTreeLockReason', () => {
  test.each([
    [expected.lockReason, { changeId: expected.changeId, epoch: 3 }],
    [`${PLATFORM_SLUG} change e0`, { changeId: 'change', epoch: 0 }],
    [`${PLATFORM_SLUG} change e-1`, null],
    [`${PLATFORM_SLUG} change epoch1`, null],
    ['other', null],
    [null, null],
  ] as const)('parses %#', (reason, parsed) => {
    expect(parseChangeTreeLockReason(reason)).toEqual(parsed)
  })
})

test('a taskless flow has its own temporary branch', () => {
  const id = '01990000-0000-7000-8000-000000002908'
  expect(treeIdentity({ id, taskKey: null, number: 7, epoch: 3 }, { path: '/repo' })).toEqual({
    path: `/repo/.claude/worktrees/orch-${id}`,
    branch: `flow-7-orch-${id}`,
    lockReason: `${PLATFORM_SLUG} ${id} e3`,
    changeId: id,
    taskKey: null,
  })
})
