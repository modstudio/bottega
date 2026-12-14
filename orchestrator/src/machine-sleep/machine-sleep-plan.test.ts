import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { briefOpenSessions } from '../session/session-brief-step.ts'
import type { HetznerClient, HetznerImage } from './hetzner-client.ts'
import { requireValidBriefMinutes } from './machine-sleep-config.ts'
import {
  executeMachineSleep,
  MACHINE_LABEL_KEY,
  PURPOSE_LABEL_KEY,
} from './machine-sleep-executor.ts'
import { snapshotsToDelete } from './machine-sleep-plan.ts'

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
  const newImage = image(30, '2026-12-03T00:00:00Z')
  const imageFixture = [
    newImage,
    image(29, '2026-12-02T00:00:00Z'),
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
          labels: {},
          server_type: { name: 'ccx33' },
          location: { name: 'ash' },
          public_net: { ipv4: { id: 20 }, ipv6: { id: 21 } },
        }),
      updatePrimaryIp: async (id, input) => {
        primaryIpUpdates.push({ id, ...input })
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
        const terms = selector.split(',').map((term) => term.split('=', 2) as [string, string])
        return call(
          'listImagesByLabel',
          imageFixture.filter((candidate) =>
            terms.every(([key, value]) => candidate.labels[key] === value),
          ),
        )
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
      const result = await executeMachineSleep(
        { machineName: 'box', keepSnapshots: 1 },
        {
          client,
          briefSessions: noBriefs,
          quiesce: async () => ({ userUnits: ['orch-sweep.service'], composeStacks: ['app'] }),
          restore: async () => {
            restored = true
          },
          wait: async () => {},
        },
      )
      expect(result.status).toBe('kept')
      expect(restored).toBe(true)
      if (failure !== 'deleteServer') expect(calls).not.toContain('deleteServer')
      if (failure === 'getAction' || failure === 'getImage') {
        expect(result).toEqual({
          status: 'kept',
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

  const result = await executeMachineSleep(
    { machineName: 'box', keepSnapshots: 1 },
    {
      client,
      briefSessions: async () => {
        throw new Error('session brief step failed')
      },
      quiesce: async () => {
        quiesced = true
        return { userUnits: [], composeStacks: [] }
      },
      restore: async () => {},
      wait: async () => {},
    },
  )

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
    { machineName: 'box', keepSnapshots: 2 },
    {
      client,
      briefSessions: noBriefs,
      quiesce: async () => ({ userUnits: ['orch-sweep.service'], composeStacks: [] }),
      restore: async () => {
        restoredAfterCleanup = calls.at(-1) === 'deleteImage'
      },
      wait: async () => {},
    },
  )

  expect(result).toEqual({
    status: 'kept',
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
  calls.length = 0
  const result = await executeMachineSleep(
    { machineName: 'box', keepSnapshots: 2 },
    {
      client,
      briefSessions: noBriefs,
      quiesce: async () => ({ userUnits: [], composeStacks: [] }),
      restore: async () => {
        calls.push('restore')
      },
      confirmationAttempts: 1,
      wait: async () => {},
    },
  )

  expect(result).toEqual({
    status: 'kept',
    error:
      'snapshot 30 was not confirmed available within the bounded wait; unconfirmed snapshot 30 deletion succeeded',
  })
  expect(calls.slice(-2)).toEqual(['deleteImage', 'restore'])
  expect(calls).not.toContain('deleteServer')
})

test('successful confirmation and retention delete the server last', async () => {
  const { client, calls, primaryIpUpdates, deletedImageIds, createdImageInputs } = stubClient()
  const result = await executeMachineSleep(
    { machineName: 'box', keepSnapshots: 1 },
    {
      client,
      briefSessions: noBriefs,
      quiesce: async () => ({ userUnits: [], composeStacks: [] }),
      restore: async () => {},
      wait: async () => {},
    },
  )
  expect(result).toEqual({ status: 'deleted', snapshotId: 30 })
  expect(primaryIpUpdates).toEqual([
    { id: 20, autoDelete: false, labels: { [MACHINE_LABEL_KEY]: 'box' } },
    { id: 21, autoDelete: false, labels: { [MACHINE_LABEL_KEY]: 'box' } },
  ])
  expect(deletedImageIds).toEqual([29])
  expect(createdImageInputs).toHaveLength(1)
  expect(createdImageInputs[0]?.labels).toMatchObject({
    [MACHINE_LABEL_KEY]: 'box',
    [PURPOSE_LABEL_KEY]: 'sleep',
  })
  expect(calls.at(-1)).toBe('deleteServer')
})

test('invalid snapshot retention refuses before quiesce or provider calls', async () => {
  const { client, calls } = stubClient()
  let quiesced = false

  await expect(
    executeMachineSleep(
      { machineName: 'box', keepSnapshots: Number.NaN },
      {
        client,
        briefSessions: noBriefs,
        quiesce: async () => {
          quiesced = true
          return { userUnits: [], composeStacks: [] }
        },
        restore: async () => {},
        wait: async () => {},
      },
    ),
  ).rejects.toThrow(`${PLATFORM_SLUG} machine config set --machine machine.sleep.keep_snapshots 2`)
  expect(quiesced).toBe(false)
  expect(calls).toEqual([])
})

test('session brief minutes require a positive integer with the setting remedy', () => {
  expect(() => requireValidBriefMinutes(1)).not.toThrow()
  expect(() => requireValidBriefMinutes(0)).toThrow(
    `${PLATFORM_SLUG} machine config set --machine machine.sleep.brief_minutes 5`,
  )
})

test('all open sessions finish briefing before quiesce begins', async () => {
  const { client } = stubClient()
  const briefed: string[] = []
  let quiesced = false

  const result = await executeMachineSleep(
    { machineName: 'box', keepSnapshots: 1 },
    {
      client,
      briefSessions: () =>
        briefOpenSessions(
          { boundMs: 5_000 },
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
      wait: async () => {},
    },
  )

  expect(result.status).toBe('deleted')
  expect(quiesced).toBe(true)
})
