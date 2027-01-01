import { expect, test } from 'bun:test'
import {
  expandChangeBoundArguments,
  expandedCursorArguments,
} from './workflow-cursor-change-arguments.ts'
import { database } from './workflow-cursor-test.fixture.ts'
import { selectChangeTreeHandles } from './workflow-cursor-worktrees.ts'

import { TREE_ARGUMENT_NAMES } from './workflow-tree-handles.ts'

const declared = new Set<string>(TREE_ARGUMENT_NAMES)

test('change-bound arguments expand current handles without overwriting stored handles', () => {
  const stored = { key: 'DEV-2925', change: ' change-2925 ' }
  expect(
    expandChangeBoundArguments(
      stored,
      {
        branch: 'DEV-2925-work',
        worktree: '/trees/dev-2925',
      },
      declared,
    ),
  ).toEqual({
    key: 'DEV-2925',
    branch: 'DEV-2925-work',
    worktree: '/trees/dev-2925',
  })
  expect(stored).toEqual({ key: 'DEV-2925', change: ' change-2925 ' })
  expect(
    expandChangeBoundArguments(
      { ...stored, branch: 'stored-branch', worktree: '/stored/tree' },
      { branch: 'resolved-branch', worktree: '/resolved/tree' },
      declared,
    ),
  ).toEqual({ key: 'DEV-2925', branch: 'stored-branch', worktree: '/stored/tree' })
})

test('cursor argument expansion distinguishes resolved, absent, and unseen trees', async () => {
  const base = {
    stored: { key: 'DEV-822', change: 'change-822' },
    workflow: 'flow',
    project: 'fixture',
    mode: 'default',
    database: database(),
  }
  await expect(
    expandedCursorArguments({
      ...base,
      resolveChange: async () => ({ branch: 'DEV-822-work', worktree: '/trees/822' }),
    }),
  ).resolves.toEqual({
    args: { key: 'DEV-822', branch: 'DEV-822-work', worktree: '/trees/822' },
    boundChange: 'change-822',
    treeState: 'resolved',
  })
  await expect(
    expandedCursorArguments({ ...base, resolveChange: async () => null }),
  ).resolves.toEqual({
    args: { key: 'DEV-822' },
    boundChange: 'change-822',
    treeState: 'absent',
  })
  await expect(
    expandedCursorArguments({
      ...base,
      stored: { ...base.stored, branch: 'named', worktree: '/named' },
      resolveChange: async () => {
        throw new Error('record unavailable')
      },
    }),
  ).resolves.toEqual({
    args: { key: 'DEV-822', branch: 'named', worktree: '/named' },
    boundChange: 'change-822',
    treeState: 'unseen',
  })
})

test('arguments without a bound change preserve their observable fields', async () => {
  const stored = { key: 'DEV-2925', branch: 'DEV-2925-work' }
  expect(expandChangeBoundArguments(stored, { branch: null, worktree: null }, declared)).toEqual(
    stored,
  )
  await expect(
    expandedCursorArguments({
      stored,
      workflow: 'flow',
      project: 'fixture',
      mode: 'default',
      database: database(),
    }),
  ).resolves.toEqual({ args: stored, boundChange: null, treeState: 'resolved' })
})

const named = { branch: 'named', worktree: '/named' }
const empty = { branch: null, worktree: null }
const recorded = { branch: 'recorded', worktree: '/recorded' }
const gone = { branch: 'recorded', worktree: null }
test.each([
  ['recorded tree present with named handles', named, recorded, named],
  ['recorded tree present without named handles', empty, recorded, recorded],
  [
    'only a branch named in the recorded tree',
    { ...empty, branch: named.branch },
    recorded,
    { ...recorded, branch: named.branch },
  ],
  [
    'only a worktree named alongside the recorded branch',
    { ...empty, worktree: named.worktree },
    recorded,
    { ...recorded, worktree: named.worktree },
  ],
  ['recorded tree gone with named handles', named, gone, named],
  ['recorded tree gone without named handles', empty, gone, gone],
  ['no recorded tree with named handles', named, null, named],
  ['no recorded tree without named handles', empty, null, empty],
] as const)('%s', (_name, supplied, tree, expected) => {
  expect(selectChangeTreeHandles(supplied, tree)).toEqual(expected)
})
