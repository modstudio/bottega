import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { concernStateDirectory, STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { briefOpenSessions } from '../session/session-brief-step.ts'
import type { HetznerClient, HetznerImage } from './hetzner-client.ts'
import {
  MACHINE_ID_LABEL_KEY,
  MACHINE_LABEL_KEY,
  PURPOSE_LABEL_KEY,
} from './machine-resource-labels.ts'
import { hasMachineSleepRunSince } from './machine-sleep-adapters.ts'
import { executeMachineSleep } from './machine-sleep-executor.ts'
import { trackMachineSleepFailures } from './machine-sleep-failures.ts'
import { snapshotsToDelete } from './machine-sleep-plan.ts'

const machineId = '10000000-0000-4000-8000-000000000007'
const otherId = '10000000-0000-4000-8000-000000000008'
const sleepInput = { machineName: 'box', machineId, formerNames: ['old-box'], keepSnapshots: 1 }

const timedPorts = {
  now: () => 0,
  wallNow: () => 0,
  hasRunSince: () => false,
  recheck: async () => ({ verdict: 'sleep' as const, reason: 'idle' }),
  wait: async () => {},
}

const noBriefs = async () => ({
  briefed: [],
  missing: [],
  elapsedMs: 0,
  diagnostic: null,
})

const image = (id: number, created: string): HetznerImage => ({
  id,
  created,
  status: 'available',
  labels: { [MACHINE_LABEL_KEY]: 'box', [PURPOSE_LABEL_KEY]: 'sleep' },
})

test('retention keeps the new snapshot and exactly the newest requested count', () => {
  const images = [
    image(1, '2026-12-01T00:00:00Z'),
    image(2, '2026-12-02T00:00:00Z'),
    image(3, '2026-12-03T00:00:00Z'),
  ]
  expect(snapshotsToDelete(images, 2, 2)).toEqual([1])
  expect(snapshotsToDelete(images.slice(0, 2), 2, 3)).toEqual([])
})

test('retention excludes non-available leftovers from the kept snapshots', () => {
  const newSnapshot = image(3, '2026-12-03T00:00:00Z')
  const leftover = { ...image(2, '2026-12-02T00:00:00Z'), status: 'creating' }
  const olderAvailable = image(1, '2026-12-01T00:00:00Z')

  expect(snapshotsToDelete([newSnapshot, leftover, olderAvailable], 3, 2)).toEqual([2])
})

function stubClient(failAt?: string): {
  client: HetznerClient
  calls: string[]
  primaryIpUpdates: Array<{ id: number; autoDelete: boolean; labels: Record<string, string> }>
  deletedImageIds: number[]
  createdImageInputs: Array<Parameters<HetznerClient['createImage']>[1]>
} {
  const calls: string[] = []
  const deletedImageIds: number[] = []
  const createdImageInputs: Array<Parameters<HetznerClient['createImage']>[1]> = []
  const primaryIpUpdates: Array<{
    id: number
    autoDelete: boolean
    labels: Record<string, string>
  }> = []
  const call = <T>(name: string, value: T): T => {
    calls.push(name)
    if (name === failAt) throw new Error(`failed ${name}`)
    return value
  }
  const newest = image(30, '2026-12-03T00:00:00Z')
  const newImage: HetznerImage = {
    ...newest,
    labels: { ...newest.labels, [MACHINE_ID_LABEL_KEY]: machineId },
  }
  const imageFixture: HetznerImage[] = [
    newImage,
    {
      ...image(29, '2026-12-02T00:00:00Z'),
      labels: { [MACHINE_LABEL_KEY]: 'old-box', [PURPOSE_LABEL_KEY]: 'sleep' },
    },
    {
      ...image(26, '2026-12-01T00:00:00Z'),
      labels: { [MACHINE_ID_LABEL_KEY]: machineId, [PURPOSE_LABEL_KEY]: 'sleep' },
    },
    {
      ...image(24, '2026-11-30T00:00:00Z'),
      labels: {
        [MACHINE_LABEL_KEY]: 'old-box',
        [MACHINE_ID_LABEL_KEY]: machineId,
        [PURPOSE_LABEL_KEY]: 'sleep',
      },
    },
    {
      ...image(25, '2026-12-01T00:00:00Z'),
      labels: {
        [MACHINE_LABEL_KEY]: 'old-box',
        [MACHINE_ID_LABEL_KEY]: otherId,
        [PURPOSE_LABEL_KEY]: 'sleep',
      },
    },
    {
      ...image(28, '2026-12-01T00:00:00Z'),
      labels: { [MACHINE_LABEL_KEY]: 'other-box', [PURPOSE_LABEL_KEY]: 'sleep' },
    },
    {
      ...image(27, '2026-11-30T00:00:00Z'),
      labels: { [MACHINE_LABEL_KEY]: 'box', [PURPOSE_LABEL_KEY]: 'backup' },
    },
  ]
  return {
    calls,
    primaryIpUpdates,
    deletedImageIds,
    createdImageInputs,
    client: {
      readOwnServerId: async () => call('readOwnServerId', 10),
      getServer: async () =>
        call('getServer', {
          id: 10,
          name: 'box',
          status: 'running',
          labels: { firewall: 'ssh-only', [MACHINE_LABEL_KEY]: 'stale-name' },
          server_type: { name: 'ccx33' },
          location: { name: 'ash' },
          public_net: { ipv4: { id: 20 }, ipv6: { id: 21 } },
        }),
      getPrimaryIp: async (id) =>
        call('getPrimaryIp', {
          id,
          type: id === 20 ? 'ipv4' : 'ipv6',
          ip: id === 20 ? '192.0.2.20' : '2001:db8::/64',
          labels: { project: 'fixture' },
        }),
      updateServerLabels: async () => {
        throw new Error('unused')
      },
      updateImageLabels: async () => {
        throw new Error('unused')
      },
      updatePrimaryIp: async (id, input) => {
        primaryIpUpdates.push({ id, autoDelete: input.autoDelete ?? true, labels: input.labels })
        return call('updatePrimaryIp', undefined)
      },
      createImage: async (_serverId, input) => {
        createdImageInputs.push(input)
        return call('createImage', {
          action: { id: 40, status: 'running' as const },
          image: newImage,
        })
      },
      getAction: async () => call('getAction', { id: 40, status: 'success' as const }),
      getImage: async () => call('getImage', newImage),
      listImagesByLabel: async (selector) => {
        const matches = imageFixture.filter(({ labels }) => {
          if (
            !selector.endsWith(`,${PURPOSE_LABEL_KEY}=sleep`) ||
            labels[PURPOSE_LABEL_KEY] !== 'sleep'
          )
            return false
          if (selector.startsWith(`${MACHINE_ID_LABEL_KEY}=${machineId},`))
            return labels[MACHINE_ID_LABEL_KEY] === machineId
          if (selector.startsWith(`${MACHINE_LABEL_KEY} in (box,old-box),`))
            return ['box', 'old-box'].includes(labels[MACHINE_LABEL_KEY] ?? '')
          throw new Error(`unexpected selector ${selector}`)
        })
        return call('listImagesByLabel', matches)
      },
      listPrimaryIpsByLabel: async () => [],
      listSshKeyIds: async () => [],
      deleteImage: async (id) => {
        deletedImageIds.push(id)
        return call('deleteImage', undefined)
      },
      deleteServer: async () => call('deleteServer', undefined),
      getServersByLabel: async () => [],
      powerOnServer: async () => ({ id: 1, status: 'success' }),
      createServer: async () => {
        throw new Error('unused')
      },
    },
  }
}

describe('sleep failure restoration', () => {
  for (const failure of [
    'readOwnServerId',
    'getServer',
    'updatePrimaryIp',
    'createImage',
    'getAction',
    'getImage',
    'listImagesByLabel',
    'deleteImage',
    'deleteServer',
  ]) {
    test(`${failure} restores quiesced resources and leaves the server`, async () => {
      const { client, calls } = stubClient(failure)
      let restored = false
      const result = await executeMachineSleep(sleepInput, {
        client,
        briefSessions: noBriefs,
        quiesce: async () => ({ userUnits: ['orch-sweep.service'], composeStacks: ['app'] }),
        restore: async () => {
          restored = true
        },
        ...timedPorts,
      })
      expect(result.status).toBe('kept')
      expect(restored).toBe(true)
      if (failure !== 'deleteServer') expect(calls).not.toContain('deleteServer')
      if (failure === 'getAction' || failure === 'getImage') {
        expect(result).toEqual({
          status: 'kept',
          failure: true,
          error: `failed ${failure}; unconfirmed snapshot 30 deletion succeeded`,
        })
        expect(calls.at(-1)).toBe('deleteImage')
      }
    })
  }
})

test('a throwing session brief port is recorded and never keeps the machine', async () => {
  const { client, calls } = stubClient()
  let quiesced = false

  const result = await executeMachineSleep(sleepInput, {
    client,
    briefSessions: async () => {
      throw new Error('session brief step failed')
    },
    quiesce: async () => {
      quiesced = true
      return { userUnits: [], composeStacks: [] }
    },
    restore: async () => {},
    ...timedPorts,
  })

  expect(result).toEqual({ status: 'deleted', snapshotId: 30 })
  expect(quiesced).toBe(true)
  expect(calls.at(-1)).toBe('deleteServer')
})

test('failed cleanup reports the unconfirmed snapshot id before restoring', async () => {
  const { client, calls } = stubClient('getAction')
  client.deleteImage = async () => {
    calls.push('deleteImage')
    throw new Error('failed cleanup deleteImage')
  }
  calls.length = 0
  let restoredAfterCleanup = false
  const result = await executeMachineSleep(
    { ...sleepInput, keepSnapshots: 2 },
    {
      client,
      briefSessions: noBriefs,
      quiesce: async () => ({ userUnits: ['orch-sweep.service'], composeStacks: [] }),
      restore: async () => {
        restoredAfterCleanup = calls.at(-1) === 'deleteImage'
      },
      ...timedPorts,
    },
  )

  expect(result).toEqual({
    status: 'kept',
    failure: true,
    error:
      'failed getAction; unconfirmed snapshot 30 deletion failed: Error: failed cleanup deleteImage',
  })
  expect(restoredAfterCleanup).toBe(true)
  expect(calls).not.toContain('deleteServer')
})

test('bounded confirmation failure deletes the unconfirmed snapshot and never deletes the server', async () => {
  const { client, calls } = stubClient()
  client.getAction = async () => {
    calls.push('getAction')
    return { id: 40, status: 'running' }
  }
  let elapsed = 0
  const waits: number[] = []
  const result = await executeMachineSleep(
    { ...sleepInput, keepSnapshots: 2 },
    {
      client,
      briefSessions: noBriefs,
      quiesce: async () => ({ userUnits: [], composeStacks: [] }),
      restore: async () => {
        calls.push('restore')
      },
      ...timedPorts,
      now: () => elapsed,
      wait: async (milliseconds) => {
        waits.push(milliseconds)
        elapsed += milliseconds
      },
    },
  )

  expect(result).toEqual({
    status: 'kept',
    failure: true,
    error:
      'snapshot 30 was not confirmed available within 30 minutes; unconfirmed snapshot 30 deletion succeeded',
  })
  expect(elapsed).toBe(1_800_000)
  expect(new Set(waits)).toEqual(new Set([5_000]))
  expect(calls.slice(-2)).toEqual(['deleteImage', 'restore'])
  expect(calls).not.toContain('deleteServer')
})

test('successful confirmation and retention delete the server last', async () => {
  const { client, calls, primaryIpUpdates, deletedImageIds, createdImageInputs } = stubClient()
  const result = await executeMachineSleep(sleepInput, {
    client,
    briefSessions: noBriefs,
    quiesce: async () => ({ userUnits: [], composeStacks: [] }),
    restore: async () => {},
    ...timedPorts,
    recheck: async () => {
      calls.push('recheck')
      return timedPorts.recheck()
    },
  })
  expect(result).toEqual({ status: 'deleted', snapshotId: 30 })
  expect(primaryIpUpdates).toEqual([
    {
      id: 20,
      autoDelete: false,
      labels: { project: 'fixture', [MACHINE_LABEL_KEY]: 'box', [MACHINE_ID_LABEL_KEY]: machineId },
    },
    {
      id: 21,
      autoDelete: false,
      labels: { project: 'fixture', [MACHINE_LABEL_KEY]: 'box', [MACHINE_ID_LABEL_KEY]: machineId },
    },
  ])
  expect(deletedImageIds).toEqual([29, 26, 24])
  expect(createdImageInputs).toHaveLength(1)
  expect(createdImageInputs[0]?.labels).toMatchObject({
    [MACHINE_ID_LABEL_KEY]: machineId,
    [MACHINE_LABEL_KEY]: 'box',
    [PURPOSE_LABEL_KEY]: 'sleep',
    firewall: 'ssh-only',
  })
  expect(calls.slice(calls.indexOf('getImage'), calls.indexOf('listImagesByLabel') + 1)).toEqual([
    'getImage',
    'recheck',
    'listImagesByLabel',
  ])
  expect(calls.at(-1)).toBe('deleteServer')
})

test('invalid snapshot retention refuses before quiesce or provider calls', async () => {
  const { client, calls } = stubClient()
  let quiesced = false

  await expect(
    executeMachineSleep(
      { ...sleepInput, keepSnapshots: Number.NaN },
      {
        client,
        briefSessions: noBriefs,
        quiesce: async () => {
          quiesced = true
          return { userUnits: [], composeStacks: [] }
        },
        restore: async () => {},
        ...timedPorts,
      },
    ),
  ).rejects.toThrow(`${PLATFORM_SLUG} config set --machine machine.sleep.keep_snapshots 2`)
  expect(quiesced).toBe(false)
  expect(calls).toEqual([])
})

test('all open sessions finish briefing before quiesce begins', async () => {
  const { client } = stubClient()
  const briefed: string[] = []
  let quiesced = false

  const result = await executeMachineSleep(sleepInput, {
    client,
    briefSessions: () =>
      briefOpenSessions(
        { boundMs: 5_000, retryCommand: `${PLATFORM_SLUG} machine sleep --if-idle` },
        {
          list: () =>
            ['one', 'two', 'three'].map((session) => ({
              session,
              harness: 'claude-code',
              pid: 42,
              presence: null,
            })),
          write: async (session) => {
            briefed.push(session.session)
          },
          scheduleDeadline: () => () => {},
          writeMissing: () => {},
        },
      ),
    quiesce: async () => {
      expect(briefed).toEqual(['one', 'two', 'three'])
      quiesced = true
      return { userUnits: [], composeStacks: [] }
    },
    restore: async () => {},
    ...timedPorts,
  })

  expect(result.status).toBe('deleted')
  expect(quiesced).toBe(true)
})

test.each(['keep', 'report', 'throw'] as const)(
  'recheck %s removes only the new snapshot and restores services',
  async (verdict) => {
    const { client, calls, deletedImageIds } = stubClient()
    const result = await executeMachineSleep(sleepInput, {
      ...timedPorts,
      client,
      briefSessions: noBriefs,
      quiesce: async () => ({ userUnits: ['unit.service'], composeStacks: [] }),
      restore: async (resources) => {
        expect(resources.userUnits).toEqual(['unit.service'])
        calls.push('restore')
      },
      recheck: async () => {
        calls.push('recheck')
        if (verdict === 'throw') throw new Error('recheck unavailable')
        return { verdict, fact: 'live runs', reason: 'recheck unavailable' }
      },
    })
    expect(result).toEqual({
      status: 'kept',
      failure: verdict !== 'keep',
      error: 'recheck unavailable; unused snapshot 30 deletion succeeded',
    })
    expect(deletedImageIds).toEqual([30])
    expect(calls.slice(calls.indexOf('getImage'))).toEqual([
      'getImage',
      'recheck',
      'deleteImage',
      'restore',
    ])
  },
)

test.each(['before', 'at', 'after'] as const)(
  'a finished run stamped %s the quiesce boundary is checked before server deletion',
  async (timing) => {
    const database = new Database(':memory:')
    try {
      database.exec('CREATE TABLE run (started_at TEXT, status TEXT)')
      const boundary = Date.parse('2026-12-30T00:00:00.000Z')
      const { client, calls, deletedImageIds } = stubClient()
      const getImage = client.getImage
      let wallNow = boundary
      client.getImage = async (id) => {
        const offset = { before: -1, at: 0, after: 1 }[timing]
        database
          .query('INSERT INTO run VALUES (?, ?)')
          .run(new Date(boundary + offset).toISOString(), 'ok')
        return getImage(id)
      }
      const result = await executeMachineSleep(sleepInput, {
        ...timedPorts,
        client,
        wallNow: () => wallNow,
        hasRunSince: (at) => hasMachineSleepRunSince(at, database),
        briefSessions: noBriefs,
        quiesce: async () => {
          wallNow += 10
          return { userUnits: [], composeStacks: [] }
        },
        restore: async () => {
          calls.push('restore')
        },
      })
      if (timing === 'before') {
        expect(result.status).toBe('deleted')
        expect(calls).toContain('deleteServer')
      } else {
        expect(result).toMatchObject({ status: 'kept', failure: false })
        expect(deletedImageIds).toEqual([30])
        expect(calls.slice(calls.indexOf('getImage'))).toEqual([
          'getImage',
          'deleteImage',
          'restore',
        ])
      }
    } finally {
      database.close()
    }
  },
)

test.each(['boundary read', 'snapshot cleanup', 'service restore'] as const)(
  'a failed %s counts as a failed sleep and keeps the server',
  async (failure) => {
    const { client, calls } = stubClient(failure === 'snapshot cleanup' ? 'deleteImage' : undefined)
    const result = await executeMachineSleep(sleepInput, {
      ...timedPorts,
      client,
      briefSessions: noBriefs,
      quiesce: async () => ({ userUnits: [], composeStacks: [] }),
      recheck: async () => ({ verdict: 'keep', fact: 'live runs', reason: 'activity resumed' }),
      hasRunSince: () => {
        if (failure === 'boundary read') throw new Error('unreadable run history')
        return false
      },
      restore: async () => {
        calls.push('restore')
        if (failure === 'service restore') throw new Error('restart failed')
      },
    })
    const diagnostic = {
      'boundary read': 'unreadable run history',
      'snapshot cleanup': 'deletion failed',
      'service restore': 'restart failed',
    }[failure]
    expect(result).toMatchObject({
      status: 'kept',
      failure: true,
      error: expect.stringContaining(diagnostic),
    })
    expect(calls.slice(calls.indexOf('getImage'))).toEqual(['getImage', 'deleteImage', 'restore'])
  },
)

test('a successful sleep snapshots no stale failure streak', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sleep-streak-snapshot-'))
  const env = { [STATE_HOME_ENV]: root }
  const file = join(concernStateDirectory('orchestrator', env), 'machine-sleep-failures.json')
  try {
    await trackMachineSleepFailures(
      async () => ({ status: 'kept', failure: true, error: 'seed' }),
      env,
    )
    expect(existsSync(file)).toBe(true)
    const { client } = stubClient()
    const createImage = client.createImage
    client.createImage = (...args) => {
      expect(existsSync(file)).toBe(false)
      return createImage(...args)
    }
    const result = await trackMachineSleepFailures(
      () =>
        executeMachineSleep(sleepInput, {
          ...timedPorts,
          client,
          briefSessions: noBriefs,
          quiesce: async () => {
            expect(existsSync(file)).toBe(false)
            return { userUnits: [], composeStacks: [] }
          },
          restore: async () => {},
        }),
      env,
    )
    expect(result.status).toBe('deleted')
    expect(existsSync(file)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
