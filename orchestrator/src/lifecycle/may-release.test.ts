import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { mayRelease, type ReleaseObservation } from './may-release.ts'

const tree: LifecycleResourceRecord = {
  id: 'tree-id',
  changeId: 'change-id',
  parentId: null,
  name: null,
  machine: 'this-machine',
  kind: 'tree',
  path: '/tmp/tree',
  branch: 'DEV-2909-tree',
  desired: 'released',
  observed: 'present',
  observedAt: null,
  epoch: 4,
  undo: null,
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
}
const observed: ReleaseObservation = {
  present: true,
  lockReason: `${PLATFORM_SLUG} change-id e4`,
  dirty: [],
  landed: true,
  unpushed: 0,
}
const decide = (overrides: Partial<Parameters<typeof mayRelease>[0]> = {}) =>
  mayRelease({
    tree,
    changeEpoch: 4,
    changeKey: 'DEV-2909',
    machine: 'this-machine',
    liveClaims: [],
    runTreeHolders: [],
    observation: observed,
    ...overrides,
  })

describe('mayRelease', () => {
  test('keeps a wanted tree before considering teardown facts', () => {
    expect(decide({ tree: { ...tree, desired: 'present' } })).toMatchObject({
      kind: 'keep',
      reason: expect.stringContaining('wanted'),
    })
  })

  test('keeps a tree owned by another machine', () => {
    expect(decide({ tree: { ...tree, machine: 'other' } })).toMatchObject({
      kind: 'keep',
      reason: expect.stringContaining('other machine'),
    })
  })

  test('keeps an epoch-fenced tree', () => {
    expect(decide({ tree: { ...tree, epoch: 3 } })).toMatchObject({
      kind: 'keep',
      reason: expect.stringContaining('fenced'),
    })
  })

  test('names all live holders and only promises a reconciler retry', () => {
    expect(
      decide({
        liveClaims: [
          { holderKind: 'attempt', holderId: 'run-1' },
          { holderKind: 'process', holderId: '42' },
        ],
      }),
    ).toEqual({
      kind: 'keep',
      cause: 'live-claim',
      reason: 'live claim: attempt run-1, process 42',
      remedy: 'the machine reconciler will retry after the named holder exits',
    })
  })

  test('releases an already absent tree before inspecting its lock or work', () => {
    expect(
      decide({
        observation: {
          ...observed,
          present: false,
          lockReason: 'somebody else',
          dirty: ['valuable.txt'],
        },
      }),
    ).toEqual({ kind: 'release' })
  })

  test('archives an absent tree whose branch still has unique commits', () => {
    expect(
      decide({
        observation: { ...observed, present: false, landed: false, unpushed: 2 },
      }),
    ).toEqual({ kind: 'archive-then-release' })
  })

  test('releases an already observed-absent tree without re-archiving its retained branch', () => {
    expect(
      decide({
        tree: { ...tree, observed: 'absent' },
        observation: { ...observed, present: false, landed: false, unpushed: 2 },
      }),
    ).toEqual({ kind: 'release' })
  })

  test('stops for a lock that does not name the change', () => {
    expect(decide({ observation: { ...observed, lockReason: 'unknown owner' } })).toMatchObject({
      kind: 'stop',
      reason: expect.stringContaining('unknown owner'),
    })
  })

  test('stops when the lock reason does not parse', () => {
    expect(decide({ observation: { ...observed, lockReason: null } })).toMatchObject({
      kind: 'stop',
      reason: expect.stringContaining('unknown owner'),
    })
    expect(
      decide({
        observation: { ...observed, lockReason: `${PLATFORM_SLUG} prefix-change-id-suffix e4` },
      }),
    ).toMatchObject({ kind: 'stop', reason: expect.stringContaining('unknown owner') })
  })

  test('keeps dirty files and names their count and reclaim remedy', () => {
    expect(decide({ observation: { ...observed, dirty: ['one', 'two'] } })).toMatchObject({
      kind: 'keep',
      reason: expect.stringContaining('2 modified or untracked files'),
      remedy: expect.stringContaining('tree reclaim DEV-2909'),
    })
  })

  test('archives an unlanded branch with unique commits', () => {
    expect(decide({ observation: { ...observed, landed: false, unpushed: 2 } })).toEqual({
      kind: 'archive-then-release',
    })
  })

  test('#2587 releases a landed clean tree without naming a refusal verb', () => {
    expect(decide()).toEqual({ kind: 'release' })
  })

  test('C2 the lifecycle row change is the only ownership authority', () => {
    expect(
      decide({ observation: { ...observed, lockReason: `${PLATFORM_SLUG} change-id e99` } }),
    ).toEqual({ kind: 'release' })
  })
})
