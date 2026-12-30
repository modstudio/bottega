import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ChangeTreeTeardownPorts,
  runHostedComposeUndo,
  teardownChangeTree as runTeardownChangeTree,
  teardownHostedChangeTreeChildren,
} from './change-tree-teardown.ts'

const teardownChangeTree = (
  input: Omit<Parameters<typeof runTeardownChangeTree>[0], 'treeObserved'> & {
    treeObserved?: 'unknown' | 'present' | 'absent'
  },
) => runTeardownChangeTree({ treeObserved: 'present', ...input })

const observation = (overrides: Record<string, unknown> = {}) => ({
  present: true,
  lockReason: `${PLATFORM_SLUG} change e2`,
  dirty: [],
  landed: true,
  unpushed: 0,
  ...overrides,
})

const ports = (
  events: string[],
  overrides: Partial<ChangeTreeTeardownPorts> = {},
): ChangeTreeTeardownPorts => ({
  teardownChildren: async () => {
    events.push('children')
  },
  archiveBranch: async () => {
    events.push('archive')
    return { branch: 'DEV-2928-work', archiveRef: 'refs/orch/archive/branch-disposal/archive' }
  },
  refreshDecision: async () => {
    events.push('recheck')
    return { decision: { kind: 'release' }, observation: observation() }
  },
  unlock: async () => {
    events.push('unlock')
  },
  relock: async () => {
    events.push('relock')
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

test('hosted teardown stops a service before dropping a database', async () => {
  const events: string[] = []
  const child = (kind: 'service' | 'database', name: string) => ({
    id: `${kind}-id`,
    kind,
    name,
    observed: 'present' as const,
    undo: {},
  })
  expect(
    await teardownHostedChangeTreeChildren({
      children: [child('database', 'app'), child('service', 'web')],
      projectRoot: '/project',
      treeId: 'tree-id',
      serviceUndo: async () => {
        events.push('service')
        return { ok: true }
      },
      databaseUndo: () => {
        events.push('database')
        return { ok: true }
      },
      observe: async () => {},
    }),
  ).toEqual({ ok: true })
  expect(events).toEqual(['service', 'database'])
})

test('teardown archives unique commits and follows the fixed order', async () => {
  const events: string[] = []
  let reads = 0
  expect(
    await teardownChangeTree({
      decision: { kind: 'archive-then-release' },
      ports: ports(events, {
        refreshDecision: async () => {
          events.push('recheck')
          reads += 1
          return {
            decision: reads === 1 ? { kind: 'archive-then-release' } : { kind: 'release' },
            observation: observation({ landed: false, unpushed: reads === 1 ? 2 : 0 }),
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
    ports: ports(events, {
      refreshDecision: async () => ({
        decision: {
          kind: 'keep',
          cause: 'live-claim',
          reason: 'live claim: attempt run-1',
          remedy: 'the machine reconciler will retry after the named holder exits',
        },
        observation: observation(),
      }),
    }),
  })
  await expect(action).resolves.toMatchObject({ kind: 'kept', decision: { kind: 'keep' } })
  expect(events).toEqual([])
})

test('a live claim discovered immediately before unlock keeps the tree locked', async () => {
  const events: string[] = []
  let reads = 0
  const result = await teardownChangeTree({
    decision: { kind: 'release' },
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        reads += 1
        return reads === 1
          ? { decision: { kind: 'release' }, observation: observation() }
          : {
              decision: {
                kind: 'keep',
                cause: 'live-claim',
                reason: 'live claim: attempt run-1',
                remedy: 'the machine reconciler will retry after the named holder exits',
              },
              observation: observation(),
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
    ports: ports(events, {
      removePlain: async () => {
        events.push('remove')
        return { ok: false, message: 'modified files remain' }
      },
    }),
  })
  expect(result).toEqual({ kind: 'kept', message: 'modified files remain' })
  expect(events).toEqual([
    'recheck',
    'children',
    'recheck',
    'unlock',
    'remove',
    'relock',
    'record-keep',
  ])
})

test('a refusal at the removal boundary re-locks before surfacing the error', async () => {
  const events: string[] = []
  await expect(
    teardownChangeTree({
      decision: { kind: 'release' },
      ports: ports(events, {
        removePlain: async () => {
          events.push('remove')
          throw new Error('live claim appeared')
        },
      }),
    }),
  ).rejects.toThrow('live claim appeared')
  expect(events).toEqual(['recheck', 'children', 'recheck', 'unlock', 'remove', 'relock'])
})

test('an absent tree still finishes children, deletes its landed branch and records absence', async () => {
  const events: string[] = []
  await teardownChangeTree({
    decision: { kind: 'release' },
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        return { decision: { kind: 'release' }, observation: observation({ present: false }) }
      },
    }),
  })
  expect(events).toEqual(['recheck', 'children', 'recheck', 'branch', 'absent'])
})

test('an already released absent tree makes no teardown writes on a later pass', async () => {
  const events: string[] = []
  const result = await teardownChangeTree({
    decision: { kind: 'release' },
    treeObserved: 'absent',
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        return {
          decision: { kind: 'release' },
          observation: observation({ present: false, landed: false, unpushed: 2 }),
        }
      },
    }),
  })
  expect(result).toEqual({ kind: 'released' })
  expect(events).toEqual(['recheck'])
})

test('teardown archives unique commits, removes the tree, and keeps its branch visibly', async () => {
  const events: string[] = []
  const keepMessages: string[] = []
  const result = await teardownChangeTree({
    decision: { kind: 'archive-then-release' },
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        return {
          decision: { kind: 'archive-then-release' },
          observation: observation({ landed: false, unpushed: 2 }),
        }
      },
      recordKeep: async (message) => {
        events.push('record-keep')
        keepMessages.push(message)
      },
    }),
  })
  expect(events).toEqual([
    'recheck',
    'children',
    'archive',
    'recheck',
    'unlock',
    'remove',
    'absent',
    'record-keep',
  ])
  expect(result).toEqual({
    kind: 'released',
    message:
      'kept branch DEV-2928-work with 2 unlanded commits; archived at refs/orch/archive/branch-disposal/archive',
  })
  expect(keepMessages).toEqual([
    'kept branch DEV-2928-work with 2 unlanded commits; archived at refs/orch/archive/branch-disposal/archive',
  ])
})

test('a retained branch is observed absent before a failing keep write', async () => {
  const events: string[] = []
  await expect(
    teardownChangeTree({
      decision: { kind: 'archive-then-release' },
      ports: ports(events, {
        refreshDecision: async () => ({
          decision: { kind: 'archive-then-release' },
          observation: observation({ landed: false, unpushed: 2 }),
        }),
        recordKeep: async () => {
          events.push('record-keep')
          throw new Error('keep write failed')
        },
      }),
    }),
  ).rejects.toThrow('keep write failed')
  expect(events).toEqual(['children', 'archive', 'unlock', 'remove', 'absent', 'record-keep'])
})

test('#3025 C6 a clean unpushed-zero branch is deleted so the same name can be recreated', async () => {
  const events: string[] = []
  await teardownChangeTree({
    decision: { kind: 'release' },
    ports: ports(events, {
      refreshDecision: async () => ({
        decision: { kind: 'release' },
        observation: observation({ landed: false, unpushed: 0 }),
      }),
    }),
  })
  expect(events).toContain('branch')
})

test('a clean commit discovered by the before-unlock refresh is archived before deletion', async () => {
  const events: string[] = []
  let reads = 0
  await teardownChangeTree({
    decision: { kind: 'release' },
    ports: ports(events, {
      refreshDecision: async () => {
        events.push('recheck')
        reads += 1
        return reads === 1
          ? { decision: { kind: 'release' }, observation: observation({ landed: false }) }
          : {
              decision: { kind: 'archive-then-release' },
              observation: observation({ landed: false, unpushed: 1 }),
            }
      },
    }),
  })
  expect(events).toEqual([
    'recheck',
    'children',
    'recheck',
    'archive',
    'unlock',
    'remove',
    'absent',
    'record-keep',
  ])
})

const composeChild = {
  id: 'compose-id',
  kind: 'compose' as const,
  name: 'app',
  observed: 'present' as const,
  undo: { project: 'app-tree', files: ['compose.yml'] },
}

test('hosted Compose teardown removes the images its project labeled', () => {
  const calls: string[][] = []
  const undone = runHostedComposeUndo(composeChild, (argv) => {
    calls.push(argv)
    return {
      ok: true,
      stdout: argv.includes('ls') ? 'app-tree-web:latest\tsha-web\n' : '',
      stderr: '',
    }
  })
  expect(undone).toEqual({ ok: true })
  expect(calls[0]).toContain('down')
  expect(calls[1]).toContain('label=com.docker.compose.project=app-tree')
  expect(calls[2]).toEqual(['docker', 'image', 'rm', 'app-tree-web:latest'])
})

test('hosted Compose teardown touches no image when down fails', () => {
  const calls: string[][] = []
  const undone = runHostedComposeUndo(composeChild, (argv) => {
    calls.push(argv)
    return { ok: false, stdout: '', stderr: 'daemon stopped' }
  })
  expect(undone).toMatchObject({ ok: false, detail: expect.stringContaining('daemon stopped') })
  expect(calls).toHaveLength(1)
})

test('a released tree reports the pending directory deletion', async () => {
  const message = 'pending deletion of /removing/tree: permission denied'
  const result = await teardownChangeTree({
    decision: { kind: 'release' },
    ports: ports([], { removePlain: async () => ({ ok: true, message }) }),
  })
  expect(result).toEqual({ kind: 'released', message })
})
