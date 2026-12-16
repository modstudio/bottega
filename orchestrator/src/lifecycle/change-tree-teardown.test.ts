import { expect, test } from 'bun:test'
import {
  type ChangeTreeTeardownPorts,
  teardownChangeTree,
} from './change-tree-teardown.ts'

const ports = (
  events: string[],
  overrides: Partial<ChangeTreeTeardownPorts> = {},
): ChangeTreeTeardownPorts => ({
  teardownChildren: async () => {
    events.push('children')
  },
  archiveBranch: async () => {
    events.push('archive')
  },
  refreshDecision: async () => {
    events.push('recheck')
    return { decision: { kind: 'release' }, present: true }
  },
  unlock: async () => {
    events.push('unlock')
  },
  removePlain: async () => {
    events.push('remove')
    return { ok: true }
  },
  recordKeep: async () => {
    events.push('record-keep')
  },
  deleteBranch: async () => {
    events.push('branch')
  },
  observeAbsent: async () => {
    events.push('absent')
  },
  ...overrides,
})

test('teardown archives unique commits and follows the fixed order', async () => {
  const events: string[] = []
  let reads = 0
  expect(
    await teardownChangeTree({
      decision: { kind: 'archive-then-release' },
      landed: false,
      unpushed: 2,
      ports: ports(events, {
        refreshDecision: async () => {
          events.push('recheck')
          reads += 1
          return {
            decision: reads === 1 ? { kind: 'archive-then-release' } : { kind: 'release' },
            present: true,
          }
        },
      }),
    }),
  ).toEqual({ kind: 'released' })
  expect(events).toEqual([
    'recheck',
    'children',
    'archive',
    'recheck',
    'unlock',
    'remove',
    'branch',
    'absent',
  ])
})

test('a live claim discovered before children keeps the tree without destructive work', async () => {
  const events: string[] = []
  const action = teardownChangeTree({
    decision: { kind: 'release' },
    landed: true,
    unpushed: 0,
    ports: ports(events, {
      refreshDecision: async () => ({
        decision: {
          kind: 'keep',
          reason: 'live claim: attempt run-1',
          remedy: 'the machine reconciler will retry after the named holder exits',
        },
        present: true,
      }),
    }),
  })
  await expect(action).resolves.toMatchObject({ kind: 'kept', decision: { kind: 'keep' } })
  expect(events).toEqual([])
})

test('a live claim discovered immediately before unlock keeps the tree', async () => {
  const events: string[] = []
  let reads = 0
  const result = await teardownChangeTree({
    decision: { kind: 'release' },
    landed: true,
    unpushed: 0,
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        reads += 1
        return reads === 1
          ? { decision: { kind: 'release' }, present: true }
          : {
              decision: {
                kind: 'keep',
                reason: 'live claim: attempt run-1',
                remedy: 'the machine reconciler will retry after the named holder exits',
              },
              present: true,
            }
      },
    }),
  })
  expect(result).toMatchObject({ kind: 'kept', decision: { kind: 'keep' } })
  expect(events).toEqual(['recheck', 'children', 'recheck'])
})

test('plain git refusal records unique work and stops before branch deletion', async () => {
  const events: string[] = []
  const result = await teardownChangeTree({
    decision: { kind: 'release' },
    landed: true,
    unpushed: 0,
    ports: ports(events, {
      removePlain: async () => {
        events.push('remove')
        return { ok: false, message: 'modified files remain' }
      },
    }),
  })
  expect(result).toEqual({ kind: 'kept', message: 'modified files remain' })
  expect(events).toEqual(['recheck', 'children', 'recheck', 'unlock', 'remove', 'record-keep'])
})

test('an absent tree still finishes children, deletes its landed branch and records absence', async () => {
  const events: string[] = []
  await teardownChangeTree({
    decision: { kind: 'release' },
    landed: true,
    unpushed: 0,
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        return { decision: { kind: 'release' }, present: false }
      },
    }),
  })
  expect(events).toEqual(['recheck', 'children', 'recheck', 'branch', 'absent'])
})

test('a clean unpushed-zero branch is deleted even when it was neither landed nor archived', async () => {
  const events: string[] = []
  await teardownChangeTree({
    decision: { kind: 'release' },
    landed: false,
    unpushed: 0,
    ports: ports(events),
  })
  expect(events).toContain('branch')
})
