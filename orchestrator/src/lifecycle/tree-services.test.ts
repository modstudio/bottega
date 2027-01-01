import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { teardownHostedChangeTreeChildren } from './change-tree-teardown.ts'
import { ipv6LoopbackAvailable } from './ipv6-loopback.fixture.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { treeServiceLinuxParent } from './tree-service-linux-wrapper.ts'
import {
  ownServiceGroups,
  serviceReadinessDecision,
  serviceStopIdentityDecision,
  startTreeServices,
  stopRecordedTreeService,
  tcpReady,
  treeServiceLeaseHeldError,
  treeServiceLogDirectory,
  treeServiceLogPath,
} from './tree-services.ts'

const confinement = { closedNetwork: false, launch: async (argv: string[]) => argv }

test.skipIf(!ipv6LoopbackAvailable())(
  'tcp readiness accepts an IPv6 loopback listener (skipped when ::1 is unavailable)',
  async () => {
    const listener = Bun.listen({ hostname: '::1', port: 0, socket: { data() {} } })
    try {
      expect(await tcpReady(listener.port)).toBe(true)
    } finally {
      listener.stop(true)
    }
  },
)

test('tree service logs are partitioned by tree', () => {
  const first = treeServiceLogDirectory('DEV-2928-orch-first')
  const second = treeServiceLogDirectory('DEV-2928-orch-second')
  expect(first).not.toBe(second)
  expect(relative(first, second)).toStartWith('..')
  expect(relative(second, first)).toStartWith('..')

  const serviceLog = treeServiceLogPath('DEV-2928-orch-first', 'web')
  expect(relative(first, serviceLog)).toBe('web.log')
})

describe('tree service decisions', () => {
  test.each([
    [{ ready: true, alive: true, nowMs: 0, deadlineMs: 1 }, 'ready'],
    [{ ready: false, alive: true, nowMs: 0, deadlineMs: 1 }, 'waiting'],
    [{ ready: false, alive: true, nowMs: 1, deadlineMs: 1 }, 'timed-out'],
    [{ ready: false, alive: false, nowMs: 0, deadlineMs: 1 }, 'exited'],
  ] as const)('classifies readiness %#', (input, expected) => {
    expect(serviceReadinessDecision(input)).toBe(expected)
  })

  test.each([
    [{ alive: false, recordedStartTime: 'one', observedStartTime: null }, 'absent'],
    [{ alive: true, recordedStartTime: 'one', observedStartTime: 'one' }, 'stop'],
    [{ alive: true, recordedStartTime: 'one', observedStartTime: 'two' }, 'reused'],
    [{ alive: true, recordedStartTime: 'one', observedStartTime: null }, 'unknown'],
  ] as const)('classifies process identity %#', (input, expected) => {
    expect(serviceStopIdentityDecision(input)).toBe(expected)
  })
})

test('a conflicting change lease names the holder and retry remedy', () => {
  const message = treeServiceLeaseHeldError('DEV-2924').message
  expect(message).toContain('refusal: tree.service-change-leased')
  expect(message).toContain('cleared by: retry after the holder finishes')
})

const child = {
  id: 'child',
  parentId: 'tree-id',
  kind: 'service' as const,
  name: 'web',
  desired: 'present' as const,
  observed: 'present' as const,
  undo: { pid: 42, pgid: 42, startedAt: 'birth', log: '/logs/web.log' },
}

describe('own service groups', () => {
  test('includes a live service leader with its recorded start time', () => {
    expect(
      ownServiceGroups([child], {
        alive: () => true,
        groupAlive: () => true,
        startTime: () => 'birth',
      }),
    ).toEqual(new Set([42]))
  })

  test.each([
    ['live group', true, new Set([42])],
    ['absent group', false, new Set<number>()],
  ] as const)('classifies an absent leader with a %s', (_name, groupAlive, expected) => {
    expect(
      ownServiceGroups([child], {
        alive: () => false,
        groupAlive: () => groupAlive,
        startTime: () => null,
      }),
    ).toEqual(expected)
  })

  test.each([
    ['reused start time', { ...child }, true, 'another birth'],
    ['unknown start time', { ...child }, true, null],
    ['incomplete undo', { ...child, undo: { pid: 42 } }, true, 'birth'],
    ['absent observation', { ...child, observed: 'absent' as const }, true, 'birth'],
  ] as const)('%s contributes no group', (_name, recorded, alive, startTime) => {
    expect(
      ownServiceGroups([recorded], {
        alive: () => alive,
        groupAlive: () => true,
        startTime: () => startTime,
      }),
    ).toEqual(new Set())
  })
})

test('a reused service pid is never signaled', async () => {
  let signals = 0
  expect(
    await stopRecordedTreeService(child, {
      alive: () => true,
      groupAlive: () => false,
      startTime: () => 'another birth',
      terminate: async () => {
        signals += 1
        return { exited: true, reason: null }
      },
    }),
  ).toEqual({ ok: true })
  expect(signals).toBe(0)
})

test('an alive service with unknown start time is not signaled or reported absent', async () => {
  let signals = 0
  expect(
    await stopRecordedTreeService(child, {
      alive: () => true,
      groupAlive: () => true,
      startTime: () => null,
      terminate: async () => {
        signals += 1
        return { exited: true, reason: null }
      },
    }),
  ).toEqual({ ok: false, detail: 'service pid 42 start time could not be observed' })
  expect(signals).toBe(0)
})

test('a dead leader with a live recorded group is terminated', async () => {
  const terminatedGroups: number[] = []
  expect(
    await stopRecordedTreeService(child, {
      alive: () => false,
      groupAlive: () => true,
      startTime: () => null,
      terminate: async (_pid, pgid) => {
        terminatedGroups.push(pgid)
        return { exited: true, reason: null }
      },
    }),
  ).toEqual({ ok: true })
  expect(terminatedGroups).toEqual([42])
})

test('release stops a matching service before observing it absent', async () => {
  const events: string[] = []
  expect(
    await teardownHostedChangeTreeChildren({
      children: [child],
      projectRoot: '/project',
      treeId: 'tree-id',
      serviceUndo: async (recorded) => {
        events.push(`stop:${recorded.name}`)
        return { ok: true }
      },
      observe: async (recorded) => {
        events.push(`observe:${recorded.name}`)
      },
    }),
  ).toEqual({ ok: true })
  expect(events).toEqual(['stop:web', 'observe:web'])
})

test('release keeps a service child observed when group stop fails', async () => {
  let observed = false
  const result = await teardownHostedChangeTreeChildren({
    children: [child],
    projectRoot: '/project',
    treeId: 'tree-id',
    serviceUndo: async () => ({ ok: false, detail: 'still alive' }),
    observe: async () => {
      observed = true
    },
  })
  expect(result).toMatchObject({ ok: false, step: 'service undo', detail: 'still alive' })
  expect(observed).toBe(false)
})

test('start failure is cleared by retrying the service after compensation', async () => {
  const events: string[] = []
  const lifecycle = {
    resources: async () => [],
    writeResourceIntent: async (_change: string, write: { undo: unknown }) => {
      events.push('record')
      return { ...child, observed: 'unknown', undo: write.undo }
    },
    writeResourceObservation: async (_id: string, write: { observed: string }) => {
      events.push(`observe:${write.observed}`)
      return child
    },
  } as unknown as LifecycleService
  let now = 0
  const starting = startTreeServices(
    {
      treeRoot: '/tree',
      treeName: 'tree',
      services: [
        {
          name: 'web',
          run: { command: 'serve', args: [] },
          ready: { tcp: 'web' },
          readyTimeoutSeconds: 1,
        },
      ],
      allocations: { index: 0, ports: { web: 3000 }, databases: {}, strings: {} },
      vars: {},
      environment: {},
      confinement,
      changeId: 'change',
      tree: { id: 'tree-id', machine: 'machine' },
      ownerSession: 'session',
      epoch: 1,
      destination: { destinationSpaceId: 'space' },
      lifecycle,
    },
    {
      closedNetwork: false,
      now: () => now,
      sleep: async () => {
        now = 1_000
      },
      alive: () => true,
      startTime: () => 'birth',
      probeTcp: async () => {
        events.push('probe')
        return false
      },
      spawn: () => ({ pid: 42, exitCode: () => null }),
      confine: async (argv) => argv,
      stop: async () => {
        events.push('stop')
        return { ok: true }
      },
      logPath: () => '/logs/web.log',
    },
  )
  await expect(starting).rejects.toThrow('phase start failed: service web not ready in 1s')
  await expect(starting).rejects.toThrow(
    `cleared by: ${PLATFORM_SLUG} tree start /tree --service web`,
  )
  expect(events).toEqual(['record', 'probe', 'probe', 'stop', 'observe:absent'])
})

test('restart replaces stale undo and readiness failure stops the new process', async () => {
  const oldUndo = { pid: 7, pgid: 7, startedAt: 'old birth', log: '/logs/old.log' }
  const oldChild = { ...child, undo: oldUndo }
  const observations: Array<{ observed: string; desired?: string; undo?: unknown }> = []
  let stoppedUndo: unknown
  const lifecycle = {
    resources: async () => [oldChild],
    writeResourceIntent: async () => oldChild,
    writeResourceObservation: async (
      _id: string,
      write: { observed: string; desired?: string; undo?: unknown },
    ) => {
      observations.push(write)
      return { ...oldChild, observed: write.observed, undo: write.undo ?? oldUndo }
    },
  } as unknown as LifecycleService
  let now = 0
  await expect(
    startTreeServices(
      {
        treeRoot: '/tree',
        treeName: 'tree',
        services: [
          {
            name: 'web',
            run: { command: 'serve', args: [] },
            ready: { tcp: 'web' },
            readyTimeoutSeconds: 1,
          },
        ],
        allocations: { index: 0, ports: { web: 3000 }, databases: {}, strings: {} },
        vars: {},
        confinement,
        changeId: 'change',
        tree: { id: 'tree-id', machine: 'machine' },
        ownerSession: 'session',
        epoch: 2,
        destination: { destinationSpaceId: 'space' },
        lifecycle,
      },
      {
        closedNetwork: false,
        now: () => now,
        sleep: async () => {
          now = 1_000
        },
        alive: (pid) => pid === 42,
        startTime: (pid) => (pid === 42 ? 'new birth' : null),
        probeTcp: async () => false,
        spawn: () => ({ pid: 42, exitCode: () => null }),
        confine: async (argv) => argv,
        stop: async (recorded) => {
          stoppedUndo = recorded.undo
          return { ok: true }
        },
        logPath: () => '/logs/new.log',
      },
    ),
  ).rejects.toThrow('phase start failed: service web not ready in 1s')
  const newUndo = { pid: 42, pgid: 42, startedAt: 'new birth', log: '/logs/new.log' }
  expect(observations[0]).toMatchObject({
    observed: 'unknown',
    desired: 'present',
    undo: newUndo,
  })
  expect(stoppedUndo).toEqual(newUndo)
  expect(observations[1]).toMatchObject({ observed: 'absent', desired: 'released' })
})

test('start skips a live recorded service', async () => {
  const lifecycle = { resources: async () => [child] } as unknown as LifecycleService
  expect(
    await startTreeServices(
      {
        treeRoot: '/tree',
        treeName: 'tree',
        services: [{ name: 'web', run: { command: 'serve', args: [] }, ready: { tcp: 'web' } }],
        allocations: { index: 0, ports: { web: 3000 }, databases: {}, strings: {} },
        vars: {},
        confinement,
        changeId: 'change',
        tree: { id: 'tree-id', machine: 'machine' },
        ownerSession: 'session',
        epoch: 1,
        destination: { destinationSpaceId: 'space' },
        lifecycle,
      },
      { alive: () => true, startTime: () => 'birth' },
    ),
  ).toEqual([{ name: 'web', status: 'already running' }])
})

test('a refused exec readiness plan does not spawn the service', async () => {
  let spawns = 0
  const lifecycle = { resources: async () => [] } as unknown as LifecycleService
  await expect(
    startTreeServices(
      {
        treeRoot: '/tree',
        treeName: 'tree',
        services: [
          {
            name: 'web',
            run: { command: 'serve', args: [] },
            ready: { exec: { command: 'probe', args: ['{missing}'] } },
          },
        ],
        allocations: { index: 0, ports: {}, databases: {}, strings: {} },
        vars: {},
        confinement,
        changeId: 'change',
        tree: { id: 'tree-id', machine: 'machine' },
        ownerSession: 'session',
        epoch: 1,
        destination: { destinationSpaceId: 'space' },
        lifecycle,
      },
      {
        spawn: () => {
          spawns += 1
          return { pid: 42, exitCode: () => null }
        },
      },
    ),
  ).rejects.toThrow('unavailable placeholder {missing}')
  expect(spawns).toBe(0)
})

test('a throwing readiness probe stops and observes the new service', async () => {
  const events: string[] = []
  const environments: Record<string, string>[] = []
  const launched: string[][] = []
  const spawnedWith: unknown[] = []
  const lifecycle = {
    resources: async () => [],
    writeResourceIntent: async (_change: string, write: { undo: unknown }) => ({
      ...child,
      observed: 'unknown',
      undo: write.undo,
    }),
    writeResourceObservation: async (_id: string, write: { observed: string }) => {
      events.push(`observe:${write.observed}`)
      return child
    },
  } as unknown as LifecycleService
  await expect(
    startTreeServices(
      {
        treeRoot: '/tree',
        treeName: 'tree',
        services: [
          {
            name: 'web',
            run: { command: 'serve', args: [] },
            ready: { exec: { command: 'probe', args: [] } },
          },
        ],
        allocations: { index: 0, ports: {}, databases: {}, strings: {} },
        vars: {},
        environment: { BOTTEGA_PORTS_WEB: '44001' },
        confinement,
        changeId: 'change',
        tree: { id: 'tree-id', machine: 'machine' },
        ownerSession: 'session',
        epoch: 1,
        destination: { destinationSpaceId: 'space' },
        lifecycle,
      },
      {
        closedNetwork: false,
        alive: () => true,
        startTime: () => 'new birth',
        confine: async (argv, env) => {
          environments.push(env)
          return ['srt', ...argv]
        },
        spawn: (...args) => {
          spawnedWith.push(args)
          launched.push(args[0])
          return { pid: 42, exitCode: () => null }
        },
        probeExec: (argv) => {
          launched.push(argv)
          throw new Error('probe crashed')
        },
        stop: async (recorded) => {
          events.push(`stop:${(recorded.undo as { pid: number }).pid}`)
          return { ok: true }
        },
        logPath: () => '/logs/web.log',
      },
    ),
  ).rejects.toThrow('tree.service-not-ready')
  expect(events).toEqual(['stop:42', 'observe:absent'])
  expect(launched).toEqual([
    ['srt', 'serve'],
    ['srt', 'probe'],
  ])
  expect(spawnedWith).toEqual([[['srt', 'serve'], '/tree', environments[0], '/logs/web.log']])
  expect(environments).toHaveLength(2)
  for (const environment of environments) {
    expect(environment.BOTTEGA_PORTS_WEB).toBe('44001')
    expect(
      Object.keys(environment).filter(
        (key) => !['PATH', 'HOME', 'TMPDIR', 'LANG', 'BOTTEGA_PORTS_WEB'].includes(key),
      ),
    ).toEqual([])
  }
})

function linuxStartInput() {
  const lifecycle = {
    resources: async () => [],
    writeResourceIntent: async (_change: string, write: { undo: unknown }) => ({
      ...child,
      undo: write.undo,
    }),
    writeResourceObservation: async () => child,
  } as unknown as LifecycleService
  return {
    treeRoot: '/tree',
    treeName: 'tree',
    services: [
      {
        name: 'web',
        run: { command: 'serve', args: [] },
        ready: { tcp: 'web' },
        ports: ['web', 'admin'],
      },
    ],
    allocations: { index: 0, ports: { web: 3000, admin: 3001 }, databases: {}, strings: {} },
    vars: {},
    confinement,
    changeId: 'change',
    tree: { id: 'tree-id', machine: 'machine' },
    ownerSession: 'session',
    epoch: 1,
    destination: { destinationSpaceId: 'space' },
    lifecycle,
  }
}

function launchMarker(directory: string, wrapper: string): string {
  const name = wrapper.match(/\/[a-f0-9-]+\.ready/)?.[0]
  if (!name) throw new Error('wrapper did not name its launch marker')
  return join(directory, name.slice(1))
}

test('Linux removes stale readiness and waits for a new marker before reporting ready', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tree-service-'))
  const log = join(directory, 'web.log')
  let marker = ''
  const closed: number[] = []
  let polls = 0
  try {
    await expect(
      startTreeServices(linuxStartInput(), {
        closedNetwork: true,
        logPath: () => log,
        listen: (port) => ({ fd: port + 10, stop: () => closed.push(port) }),
        confine: async (argv) => {
          marker = launchMarker(directory, argv[2]!)
          writeFileSync(marker, '')
          return argv
        },
        spawn: (argv, _cwd, _env, _log, descriptors) => {
          expect(existsSync(marker)).toBe(false)
          expect(argv).toEqual(treeServiceLinuxParent(['bash', '-c', argv.at(-1)!]))
          expect(descriptors).toEqual([3010, 3011])
          expect(closed).toEqual([])
          return { pid: 42, exitCode: () => null }
        },
        alive: () => true,
        startTime: () => 'birth',
        probeTcp: async () => true,
        sleep: async () => {
          polls += 1
          expect(closed).toEqual([3000, 3001])
          writeFileSync(marker, '')
        },
      }),
    ).resolves.toEqual([{ name: 'web', status: 'started' }])
    expect(polls).toBe(1)
    expect(existsSync(marker)).toBe(false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('Linux assigns each launch its own marker and cleans it up even on readiness failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'tree-service-'))
  const markers = new Set<string>()
  try {
    for (let launch = 0; launch < 2; launch++) {
      let marker = ''
      await expect(
        startTreeServices(linuxStartInput(), {
          closedNetwork: true,
          logPath: () => join(directory, 'web.log'),
          listen: (port) => ({ fd: port, stop() {} }),
          confine: async (argv) => {
            marker = launchMarker(directory, argv[2]!)
            markers.add(marker)
            return argv
          },
          spawn: () => ({ pid: 42, exitCode: () => 42 }),
          alive: () => false,
          startTime: () => 'birth',
          stop: async () => {
            writeFileSync(marker, '')
            return { ok: true }
          },
        }),
      ).rejects.toThrow('service web exited with 42')
      expect(existsSync(marker)).toBe(false)
    }
    expect(markers.size).toBe(2)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test.each(['busy port', 'spawn error'] as const)(
  'Linux closes acquired listeners after %s',
  async (failure) => {
    const directory = mkdtempSync(join(tmpdir(), 'tree-service-'))
    const events: string[] = []
    try {
      await expect(
        startTreeServices(linuxStartInput(), {
          closedNetwork: true,
          logPath: () => join(directory, 'web.log'),
          listen: (port) => {
            if (failure === 'busy port' && port === 3001)
              throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' })
            return { fd: port, stop: () => events.push(`close:${port}`) }
          },
          spawn: () => {
            events.push('spawn')
            throw new Error('spawn error')
          },
        }),
      ).rejects.toThrow(
        failure === 'busy port'
          ? /service web port 3001 is busy.*tree.service-port-busy.*cleared by:.*3001/
          : 'spawn error',
      )
      expect(events).toEqual(
        failure === 'busy port' ? ['close:3000'] : ['spawn', 'close:3000', 'close:3001'],
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  },
)
