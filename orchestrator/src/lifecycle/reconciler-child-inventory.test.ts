import { expect, spyOn, test } from 'bun:test'
import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { childOrphanReports } from './reconciler-child-inventory.ts'

const tree: LifecycleResourceRecord = {
  id: 'tree',
  changeId: 'change',
  parentId: null,
  name: null,
  machine: 'machine',
  kind: 'tree',
  path: '/retired/project/.claude/worktrees/change',
  branch: 'DEV-2088-change',
  desired: 'released',
  observed: 'present',
  observedAt: null,
  epoch: 2,
  undo: null,
  createdAt: '2026-12-27T04:00:00.000Z',
  updatedAt: '2026-12-27T04:00:00.000Z',
}

test('child orphan inventory skips Docker when no switched recipe or hosted child uses Compose', () => {
  const commands: string[] = []
  const spawned = spyOn(Bun, 'spawnSync').mockImplementation(((args: string[]) => {
    commands.push(args.join(' '))
    return {
      exitCode: 0,
      stdout: Buffer.from(''),
      stderr: Buffer.from(''),
      success: true,
      exitedDueToTimeout: false,
    } as ReturnType<typeof Bun.spawnSync>
  }) as typeof Bun.spawnSync)
  try {
    childOrphanReports([])
    expect(commands.filter((command) => command.startsWith('docker compose ls'))).toEqual([])
  } finally {
    spawned.mockRestore()
  }
})
test('unavailable Docker is an unknown inventory gap rather than a stop', () => {
  const spawned = spyOn(Bun, 'spawnSync').mockImplementation((() => {
    throw new Error('spawn docker ENOENT')
  }) as typeof Bun.spawnSync)
  try {
    const reports = childOrphanReports([
      {
        tree: { ...tree, id: '01a28041-4421-7695-a32d-19939cef0d68' },
        children: [
          {
            ...tree,
            id: 'compose-child',
            parentId: '01a28041-4421-7695-a32d-19939cef0d68',
            kind: 'compose',
            name: 't_01a2804144217695a32d19939cef0d68',
            undo: { project: 't_01a2804144217695a32d19939cef0d68', files: [] },
          },
        ],
      },
    ])
    expect(reports.some((report) => report.kind === 'stop')).toBeFalse()
    expect(reports).toContainEqual(
      expect.objectContaining({
        kind: 'unknown',
        reason: 'docker compose ls could not inventory change-tree projects',
      }),
    )
  } finally {
    spawned.mockRestore()
  }
})

test('recipe and database inventory failures are unknown gaps rather than stops', () => {
  const reports = childOrphanReports([], {
    compose: false,
    databaseNames: [],
    errors: ['recipe could not be loaded', 'database inventory timed out'],
  })
  expect(reports).toEqual([
    expect.objectContaining({ kind: 'unknown', reason: 'recipe could not be loaded' }),
    expect.objectContaining({ kind: 'unknown', reason: 'database inventory timed out' }),
  ])
})

test('child orphan reports classify Compose, database, and port inventories without deleting known resources', () => {
  const knownId = '01a28041-4421-7695-a32d-19939cef0d68'
  const knownToken = knownId.replaceAll('-', '')
  const orphanToken = 'f'.repeat(32)
  const reports = childOrphanReports(
    [{ tree: { ...tree, id: knownId }, children: [] }],
    {
      compose: true,
      databaseNames: [`t_${orphanToken}_app`, `t_${knownToken}_app`],
      errors: [],
    },
    {
      compose: () => ({
        names: [`t_${orphanToken}`, `t_${knownToken}`],
        error: null,
      }),
      ports: () => [
        { allocationKey: 'ports:21000', label: orphanToken },
        { allocationKey: 'ports:21010', label: knownToken },
      ],
    },
  )
  expect(reports.map((report) => report.kind).sort()).toEqual([
    'unknown-compose',
    'unknown-database',
    'unknown-ports',
  ])
  expect(reports.every((report) => report.changeId === `unknown-${orphanToken}`)).toBeTrue()
})
