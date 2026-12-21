import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { mayRelease, type ReleaseObservation } from './may-release.ts'
import {
  HOLDER_PRECEDENCE,
  holderReason,
  holderRemedy,
  type RunTreeHolderFact,
} from './run-tree-holder.ts'

const tree: LifecycleResourceRecord = {
  id: 'tree-id',
  changeId: 'change-id',
  parentId: null,
  name: null,
  machine: 'this-machine',
  kind: 'tree',
  path: '/tmp/tree',
  branch: 'DEV-2953-tree',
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
const decide = (runTreeHolders?: readonly RunTreeHolderFact[]) =>
  mayRelease({
    tree,
    changeEpoch: 4,
    changeKey: 'DEV-2953',
    machine: 'this-machine',
    liveClaims: [],
    observation: observed,
    ...(runTreeHolders ? { runTreeHolders } : {}),
  })

const ARCHIVE_UNWRITABLE: RunTreeHolderFact = {
  kind: 'pointer-gone',
  work: 'archive-unwritable',
  archivePath: '/var/archive',
}

const FACTS: Record<RunTreeHolderFact['kind'], RunTreeHolderFact> = {
  'cursor-names-tree': {
    kind: 'cursor-names-tree',
    cursorId: 'cur-1',
    workflow: 'implement',
    reference: ` --cursor 7 --project ${PLATFORM_SLUG}`,
  },
  'live-run': { kind: 'live-run', runId: 'run-1' },
  'terminal-run-owner': { kind: 'terminal-run-owner', runId: 'run-2' },
  'cwd-inside': { kind: 'cwd-inside', path: '/tmp/tree/sub' },
  'multiple-claims': { kind: 'multiple-claims', claimants: ['session-a', 'session-b'] },
  'pointer-gone': { kind: 'pointer-gone', work: 'uncommitted', files: 2 },
  unreadable: { kind: 'unreadable', what: 'the run ledger' },
}

const RELEASE_VERBS = [
  'run close-out',
  'tree open',
  'tree remove',
  'tree ship-cleanup',
  'machine sweep',
  'run discard',
  'tree reclaim',
  'machine reclaim',
  'tree create',
  'pr merge',
  'change reconcile',
  'change show',
  'tree branch dispose',
  'tree branch landed',
]

describe('run tree holder decision', () => {
  const cases: [string, RunTreeHolderFact[], object][] = [
    [
      'cursor-names-tree',
      [FACTS['cursor-names-tree']],
      {
        kind: 'keep',
        cause: 'cursor-names-tree',
        reason: 'cur-1',
        remedy: `workflow abandon --cursor 7 --project ${PLATFORM_SLUG}`,
      },
    ],
    [
      'live-run',
      [FACTS['live-run']],
      { kind: 'keep', cause: 'live-run', reason: 'run-1', remedy: 'run stop run-1' },
    ],
    [
      'cwd-inside',
      [FACTS['cwd-inside']],
      { kind: 'keep', cause: 'cwd-inside', reason: '/tmp/tree/sub', remedy: 'change directory' },
    ],
    [
      'multiple-claims',
      [FACTS['multiple-claims']],
      {
        kind: 'keep',
        cause: 'multiple-claims',
        reason: 'session-a, session-b',
        remedy: 'session-a, session-b',
      },
    ],
    [
      'pointer-gone uncommitted',
      [FACTS['pointer-gone']],
      { kind: 'keep', cause: 'pointer-gone', reason: 'uncommitted', remedy: 'commit' },
    ],
    [
      'pointer-gone archive-unwritable',
      [ARCHIVE_UNWRITABLE],
      {
        kind: 'keep',
        cause: 'pointer-gone',
        reason: '/var/archive',
        remedy: 'make /var/archive writable',
      },
    ],
    [
      'unreadable',
      [FACTS.unreadable],
      {
        kind: 'stop',
        cause: 'ownership-unknown',
        reason: 'run ledger',
        remedy:
          'fix what keeps the run ledger from being read, then repeat the close-out that observes it',
      },
    ],
  ]
  for (const [name, holders, expected] of cases) {
    test(`${name} decides`, () => {
      const decision = decide(holders)
      const { reason, remedy, ...rest } = expected as {
        reason: string
        remedy: string
      } & Record<string, string>
      expect(decision).toMatchObject(rest)
      expect((decision as { reason: string }).reason).toContain(reason)
      expect((decision as { remedy: string }).remedy).toContain(remedy)
    })
  }

  test('a terminal owner alone does not block release', () => {
    expect(decide([FACTS['terminal-run-owner']])).toEqual({ kind: 'release' })
  })

  test('pointer-gone with no work archives then releases', () => {
    expect(decide([{ kind: 'pointer-gone', work: 'none' }])).toEqual({
      kind: 'archive-then-release',
    })
  })

  test('unreadable beats a live run', () => {
    expect(decide([FACTS['live-run'], FACTS.unreadable])).toMatchObject({
      kind: 'stop',
      cause: 'ownership-unknown',
    })
  })

  test('precedence among keepers is live-run, cursor, cwd, claims, pointer', () => {
    const order = ['live-run', 'cursor-names-tree', 'cwd-inside', 'multiple-claims', 'pointer-gone']
    for (let i = 0; i < order.length; i++) {
      const facts = order.slice(i).map((kind) => FACTS[kind as RunTreeHolderFact['kind']])
      expect(decide([...facts].reverse())).toMatchObject({ kind: 'keep', cause: order[i] })
    }
  })

  test('a keeper beats pointer-gone with no work', () => {
    expect(decide([{ kind: 'pointer-gone', work: 'none' }, FACTS['live-run']])).toMatchObject({
      kind: 'keep',
      cause: 'live-run',
    })
  })

  test('a terminal owner with a cursor leaves the cursor deciding and names the run', () => {
    const decision = decide([FACTS['terminal-run-owner'], FACTS['cursor-names-tree']])
    expect(decision).toMatchObject({ kind: 'keep', cause: 'cursor-names-tree' })
    expect((decision as { reason: string }).reason).toContain('run-2')
    expect((decision as { reason: string }).reason).toContain('cur-1')
  })

  test('no holder facts decides as before', () => {
    expect(decide(undefined)).toEqual({ kind: 'release' })
    expect(decide([])).toEqual(decide(undefined))
    const dirty = { ...observed, dirty: ['a.ts'] }
    const base = { tree, changeEpoch: 4, changeKey: 'DEV-2953', machine: 'this-machine' }
    expect(mayRelease({ ...base, liveClaims: [], observation: dirty, runTreeHolders: [] })).toEqual(
      mayRelease({ ...base, liveClaims: [], observation: dirty }),
    )
  })
})

describe('holder vocabulary', () => {
  test('precedence covers every kind once, in the ruled order', () => {
    expect(HOLDER_PRECEDENCE).toEqual([
      'unreadable',
      'live-run',
      'cursor-names-tree',
      'cwd-inside',
      'multiple-claims',
      'pointer-gone',
      'terminal-run-owner',
    ])
    expect(new Set(HOLDER_PRECEDENCE).size).toBe(Object.keys(FACTS).length)
  })

  test('every kind names its holder in the reason', () => {
    for (const fact of Object.values(FACTS)) expect(holderReason(fact)).not.toBe('')
  })
})

describe('holderRemedy', () => {
  test('no remedy names a release verb', () => {
    for (const fact of Object.values(FACTS)) {
      const remedy = holderRemedy(fact)
      for (const verb of RELEASE_VERBS) expect(remedy).not.toContain(verb)
    }
    expect(holderRemedy(ARCHIVE_UNWRITABLE)).not.toContain('tree reclaim')
  })
})
