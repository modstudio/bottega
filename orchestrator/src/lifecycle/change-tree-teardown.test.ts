import { expect, test } from 'bun:test'
import {
  type ChangeTreeTeardownPorts,
  LiveClaimRemovalError,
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
  expect(
    await teardownChangeTree({
      decision: { kind: 'archive-then-release' },
      landed: false,
      ports: ports(events),
    }),
  ).toEqual({ kind: 'released' })
  expect(events).toEqual(['children', 'archive', 'recheck', 'unlock', 'remove', 'branch', 'absent'])
})

test('a live claim discovered at the removal guard is a coded error', async () => {
  const events: string[] = []
  const action = teardownChangeTree({
    decision: { kind: 'release' },
    landed: true,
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
  await expect(action).rejects.toBeInstanceOf(LiveClaimRemovalError)
  expect(events).toEqual(['children'])
})

test('plain git refusal records unique work and stops before branch deletion', async () => {
  const events: string[] = []
  const result = await teardownChangeTree({
    decision: { kind: 'release' },
    landed: true,
    ports: ports(events, {
      removePlain: async () => {
        events.push('remove')
        return { ok: false, message: 'modified files remain' }
      },
    }),
  })
  expect(result).toEqual({ kind: 'kept', message: 'modified files remain' })
  expect(events).toEqual(['children', 'recheck', 'unlock', 'remove', 'record-keep'])
})

test('an absent tree still finishes children, deletes its landed branch and records absence', async () => {
  const events: string[] = []
  await teardownChangeTree({
    decision: { kind: 'release' },
    landed: true,
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        return { decision: { kind: 'release' }, present: false }
      },
    }),
  })
  expect(events).toEqual(['children', 'recheck', 'branch', 'absent'])
})
