import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { recordApiRequest } from '../record/record-api-client.ts'
import { recordMachineClient } from '../record/record-api-client-machine.ts'
import {
  HetznerApiError,
  type HetznerClient,
  type HetznerImage,
  type HetznerServer,
} from './hetzner-client.ts'
import {
  MACHINE_ID_LABEL_KEY,
  MACHINE_LABEL_KEY,
  PURPOSE_LABEL_KEY,
} from './machine-resource-labels.ts'
import { executeMachineWake } from './machine-wake-executor.ts'
import { machineWake } from './machine-wake-run.ts'

const legacyTarget = { requested: 'linux-1', shortName: 'linux-1' }

const runningServer = (id: number): HetznerServer => ({
  id,
  name: 'linux-1',
  status: 'running',
  labels: {},
  server_type: { name: 'ccx33' },
  location: { name: 'ash' },
  public_net: { ipv4: { id: 3 }, ipv6: { id: 4 } },
})
const snapshots: HetznerImage[] = [
  {
    id: 20,
    status: 'available',
    created: '2026-02-01T00:00:00Z',
    labels: { 'server-type': 'ccx33', location: 'ash' },
  },
  {
    id: 10,
    status: 'available',
    created: '2026-01-01T00:00:00Z',
    labels: { 'server-type': 'ccx22', location: 'hil' },
  },
]
const primaryIps = [
  { id: 3, type: 'ipv4' as const, ip: '192.0.2.3', labels: {} },
  { id: 4, type: 'ipv6' as const, ip: '2001:db8::/64', labels: {} },
]

function fakeClient(overrides: Partial<HetznerClient> = {}): HetznerClient {
  const unused = async () => {
    throw new Error('unexpected provider call')
  }
  return {
    updateServerLabels: unused,
    updateImageLabels: unused,
    getPrimaryIp: unused,
    getServer: unused,
    getServersByLabel: unused,
    powerOnServer: unused,
    createImage: unused,
    getAction: unused,
    getImage: unused,
    listImagesByLabel: unused,
    listPrimaryIpsByLabel: unused,
    listSshKeyIds: unused,
    deleteImage: unused,
    updatePrimaryIp: unused,
    createServer: unused,
    deleteServer: unused,
    readOwnServerId: unused,
    ...overrides,
  }
}

const ipAssigned = new HetznerApiError('addresses unavailable', 'primary_ip_assigned')

function primaryIpRetryFixture(options: {
  create: (attempt: number) => void
  findServers?: (read: number) => HetznerServer[]
  inventoryMs?: number
}) {
  const images: number[] = []
  const waits: number[] = []
  const joined: number[] = []
  const probes: string[] = []
  let now = 0
  let reads = 0
  const wake = () =>
    executeMachineWake(legacyTarget, {
      client: fakeClient({
        getServersByLabel: async () => {
          reads += 1
          if (reads > 1) now += options.inventoryMs ?? 0
          return options.findServers?.(reads) ?? []
        },
        listImagesByLabel: async () => snapshots,
        listPrimaryIpsByLabel: async () => primaryIps,
        listSshKeyIds: async () => [],
        createServer: async ({ imageId }) => {
          images.push(imageId)
          options.create(images.length)
          return { server: runningServer(77), action: { id: 1, status: 'success' } }
        },
        getServer: async (id) => {
          joined.push(id)
          return runningServer(id)
        },
      }),
      wait: async (ms) => {
        waits.push(ms)
        now += ms
      },
      probePort: async (address) => {
        probes.push(address)
        return true
      },
      now: () => now,
    })
  return { wake, images, waits, joined, probes }
}

test('a deleting server on the first lookup is waited out before recreation', async () => {
  const f = primaryIpRetryFixture({
    create() {},
    findServers: (read) => (read < 3 ? [{ ...runningServer(7), status: 'deleting' }] : []),
  })
  expect(await f.wake()).toMatchObject({ branch: 'recreated', snapshotId: 20 })
  expect(f.waits).toEqual([5_000, 5_000])
  expect(f.images).toEqual([20])
})

test.each(['deleting server', 'assigned IP'] as const)(
  'a running server found after waiting for a %s is joined through SSH',
  async (entry) => {
    const f = primaryIpRetryFixture({
      create() {
        if (entry === 'assigned IP') throw ipAssigned
        throw new Error('unexpected recreation while a server is deleting')
      },
      findServers(read) {
        if (read === 1 && entry === 'assigned IP') return []
        if (read < 3) return [{ ...runningServer(7), status: 'deleting' }]
        return [runningServer(78)]
      },
    })
    expect(await f.wake()).toMatchObject({ branch: 'already-running', serverId: 78 })
    expect(f.waits).toEqual([5_000, 5_000])
    expect(f.probes).toEqual(['192.0.2.3'])
    expect(f.images).toEqual(entry === 'assigned IP' ? [20] : [])
  },
)

test('waits one poll interval after an assigned-IP refusal and creates the server', async () => {
  const f = primaryIpRetryFixture({
    create(attempt) {
      if (attempt === 1) throw ipAssigned
    },
  })
  expect(await f.wake()).toEqual({
    branch: 'recreated',
    serverId: 77,
    snapshotId: 20,
    elapsedMs: 5_000,
  })
  expect(f.waits).toEqual([5_000])
})

test('joins an initializing server found after an assigned-IP refusal', async () => {
  const f = primaryIpRetryFixture({
    create() {
      throw ipAssigned
    },
    findServers: (read) => (read === 1 ? [] : [{ ...runningServer(88), status: 'initializing' }]),
  })
  expect(await f.wake()).toEqual({ branch: 'powered-on', serverId: 88, elapsedMs: 5_000 })
  expect(f.joined).toEqual([88])
  expect(f.images).toEqual([20])
})

test('refuses with the retry remedy when 180 seconds elapse, including provider reads', async () => {
  const f = primaryIpRetryFixture({
    inventoryMs: 84_000,
    create() {
      throw ipAssigned
    },
  })
  await expect(f.wake()).rejects.toThrow('180 seconds; retry machine wake linux-1')
  expect(f.waits).toEqual([5_000, 5_000, 2_000])
  expect(f.images).toEqual([20, 20, 20])
})

test('a different 422 provider error fails immediately even if its message names primary_ip_assigned', async () => {
  const other = new HetznerApiError(
    'Hetzner API answered 422: primary_ip_assigned',
    'invalid_input',
  )
  const f = primaryIpRetryFixture({
    create() {
      throw other
    },
  })
  await expect(f.wake()).rejects.toBe(other)
  expect(f.waits).toEqual([])
  expect(f.images).toEqual([20])
})

test('assigned-IP refusals never consume the older snapshot attempt', async () => {
  const f = primaryIpRetryFixture({
    create(attempt) {
      if (attempt <= 2) throw ipAssigned
    },
  })
  expect((await f.wake()).snapshotId).toBe(20)
  expect(f.images).toEqual([20, 20, 20])
})

test('an already-running machine returns after exactly one provider read', async () => {
  let reads = 0
  const result = await executeMachineWake(legacyTarget, {
    client: fakeClient({
      getServersByLabel: async () => {
        reads += 1
        return [runningServer(7)]
      },
    }),
    wait: async () => {},
    probePort: async () => true,
    now: () => 100,
  })
  expect(result).toEqual({ branch: 'already-running', serverId: 7, elapsedMs: 0 })
  expect(reads).toBe(1)
})

test('an off machine is powered on and waited through SSH without recreation', async () => {
  const poweredOn: number[] = []
  const off = { ...runningServer(7), status: 'off' }
  const result = await executeMachineWake(legacyTarget, {
    client: fakeClient({
      getServersByLabel: async () => [off],
      powerOnServer: async (id) => {
        poweredOn.push(id)
        return { id: 9, status: 'running' }
      },
      getServer: async () => runningServer(7),
      listPrimaryIpsByLabel: async () => primaryIps,
    }),
    wait: async () => {},
    probePort: async (host, port, timeout) =>
      host === '192.0.2.3' && port === 22 && timeout === 3_000,
    now: () => 100,
  })
  expect(result).toEqual({ branch: 'powered-on', serverId: 7, elapsedMs: 0 })
  expect(poweredOn).toEqual([7])
})

test('recreates on both kept IPs with every SSH key and retries only the new server', async () => {
  const created: Parameters<HetznerClient['createServer']>[0][] = []
  const deletedServers: number[] = []
  let probes = 0
  const client = fakeClient({
    getServersByLabel: async () => [],
    listImagesByLabel: async () => snapshots,
    listPrimaryIpsByLabel: async () => primaryIps,
    listSshKeyIds: async () => [8, 9],
    createServer: async (input) => {
      created.push(input)
      return { server: runningServer(input.imageId * 10), action: { id: 1, status: 'running' } }
    },
    getServer: async (id) => runningServer(id),
    deleteServer: async (id) => void deletedServers.push(id),
  })
  const result = await executeMachineWake(legacyTarget, {
    client,
    wait: async () => {},
    probePort: async () => ++probes === 2,
    pollAttempts: 1,
    now: () => 100,
  })
  expect(result).toMatchObject({ branch: 'recreated', serverId: 100, snapshotId: 10 })
  expect(
    created.map(({ imageId, serverType, location, ipv4Id, ipv6Id, sshKeyIds, userData }) => ({
      imageId,
      serverType,
      location,
      ipv4Id,
      ipv6Id,
      sshKeyIds,
      userData,
    })),
  ).toEqual([
    {
      imageId: 20,
      serverType: 'ccx33',
      location: 'ash',
      ipv4Id: 3,
      ipv6Id: 4,
      sshKeyIds: [8, 9],
      userData: '#cloud-config\nssh_deletekeys: false\n',
    },
    {
      imageId: 10,
      serverType: 'ccx22',
      location: 'hil',
      ipv4Id: 3,
      ipv6Id: 4,
      sshKeyIds: [8, 9],
      userData: '#cloud-config\nssh_deletekeys: false\n',
    },
  ])
  expect(deletedServers).toEqual([200])
})

test('starting and initializing machines settle without a power-on request', async () => {
  for (const status of ['starting', 'initializing']) {
    let powerOns = 0
    const result = await executeMachineWake(legacyTarget, {
      client: fakeClient({
        getServersByLabel: async () => [{ ...runningServer(7), status }],
        powerOnServer: async () => {
          powerOns += 1
          return { id: 9, status: 'running' }
        },
        getServer: async () => runningServer(7),
        listPrimaryIpsByLabel: async () => primaryIps,
      }),
      wait: async () => {},
      probePort: async () => true,
      now: () => 100,
    })
    expect(result).toEqual({ branch: 'powered-on', serverId: 7, elapsedMs: 0 })
    expect(powerOns).toBe(0)
  }
})

test('refuses an unsettled server status without powering it on', async () => {
  let powerOns = 0
  await expect(
    executeMachineWake(legacyTarget, {
      client: fakeClient({
        getServersByLabel: async () => [{ ...runningServer(7), status: 'rebuilding' }],
        powerOnServer: async () => {
          powerOns += 1
          return { id: 9, status: 'running' }
        },
      }),
      wait: async () => {},
      probePort: async () => true,
    }),
  ).rejects.toThrow(
    'server 7 has status rebuilding; retry machine wake linux-1 once the server settles',
  )
  expect(powerOns).toBe(0)
})

test('deletes a recreated server on a running timeout but not on a provider error', async () => {
  const deletedOnTimeout: number[] = []
  const recreateClient = (getServer: HetznerClient['getServer'], deleted: number[]) =>
    fakeClient({
      getServersByLabel: async () => [],
      listImagesByLabel: async () => snapshots.slice(0, 1),
      listPrimaryIpsByLabel: async () => primaryIps,
      listSshKeyIds: async () => [],
      createServer: async (input) => ({
        server: { ...runningServer(input.imageId * 10), status: 'starting' },
        action: { id: 1, status: 'running' },
      }),
      getServer,
      deleteServer: async (id) => void deleted.push(id),
    })

  await expect(
    executeMachineWake(legacyTarget, {
      client: recreateClient(
        async (id) => ({ ...runningServer(id), status: 'starting' }),
        deletedOnTimeout,
      ),
      wait: async () => {},
      probePort: async () => true,
      pollAttempts: 1,
    }),
  ).rejects.toThrow('retry machine wake linux-1')
  expect(deletedOnTimeout).toEqual([200])

  const deletedOnProviderError: number[] = []
  const providerError = new Error('Hetzner response could not be parsed')
  await expect(
    executeMachineWake(legacyTarget, {
      client: recreateClient(async () => {
        throw providerError
      }, deletedOnProviderError),
      wait: async () => {},
      probePort: async () => true,
      pollAttempts: 1,
    }),
  ).rejects.toBe(providerError)
  expect(deletedOnProviderError).toEqual([])
})

test('timeout and snapshot-label refusals name their own remedies', async () => {
  await expect(
    executeMachineWake(legacyTarget, {
      client: fakeClient({
        getServersByLabel: async () => [{ ...runningServer(7), status: 'off' }],
        powerOnServer: async () => ({ id: 9, status: 'running' }),
        getServer: async () => ({ ...runningServer(7), status: 'starting' }),
      }),
      wait: async () => {},
      probePort: async () => true,
      pollAttempts: 1,
    }),
  ).rejects.toThrow('did not become running within 180 seconds; retry machine wake linux-1')

  await expect(
    executeMachineWake(legacyTarget, {
      client: fakeClient({
        getServersByLabel: async () => [],
        listImagesByLabel: async () => [{ ...snapshots[0]!, labels: { location: 'ash' } }],
        listPrimaryIpsByLabel: async () => primaryIps,
        listSshKeyIds: async () => [],
      }),
      wait: async () => {},
      probePort: async () => true,
    }),
  ).rejects.toThrow('add the server-type label to snapshot 20, then retry machine wake')
})

test('refuses a missing kept IP and names both snapshots after the retry fails', async () => {
  const base = {
    getServersByLabel: async () => [],
    listImagesByLabel: async () => snapshots,
    listSshKeyIds: async () => [],
  }
  await expect(
    executeMachineWake(legacyTarget, {
      client: fakeClient({ ...base, listPrimaryIpsByLabel: async () => [primaryIps[0]!] }),
      wait: async () => {},
      probePort: async () => false,
    }),
  ).rejects.toThrow('missing its kept IPv6 primary IP')

  const deleted: number[] = []
  await expect(
    executeMachineWake(legacyTarget, {
      client: fakeClient({
        ...base,
        listPrimaryIpsByLabel: async () => primaryIps,
        createServer: async (input) => ({
          server: runningServer(input.imageId * 10),
          action: { id: 1, status: 'running' },
        }),
        getServer: async (id) => runningServer(id),
        deleteServer: async (id) => void deleted.push(id),
      }),
      wait: async () => {},
      probePort: async () => false,
      pollAttempts: 1,
    }),
  ).rejects.toThrow('snapshots 20 and 10')
  expect(deleted).toEqual([200, 100])
})

const wakeId = '10000000-0000-4000-8000-000000000009'
const unrelatedId = '10000000-0000-4000-8000-000000000008'
const oldName = 'fixture-old'
const newName = 'fixture-new'
const labelById = `${MACHINE_ID_LABEL_KEY}=${wakeId}`

function wakeInventory(input: {
  serverStatus: 'running' | 'off' | 'deleted'
  label: Record<string, string>
  ipLabel?: Record<string, string>
  shortName: string
  legacySelector?: string
}) {
  const queries: string[] = []
  const writes: Parameters<HetznerClient['createServer']>[0][] = []
  const poweredOn: number[] = []
  const selectedByLabel = (selector: string, labels: Record<string, string>) => {
    const identity = selector.split(`,${PURPOSE_LABEL_KEY}=sleep`)[0]!
    if (identity === labelById) return labels[MACHINE_ID_LABEL_KEY] === wakeId
    expect(identity).toBe(input.legacySelector ?? `${MACHINE_LABEL_KEY}=${oldName}`)
    return labels[MACHINE_LABEL_KEY] === oldName
  }
  const client = fakeClient({
    getServersByLabel: async (selector) => {
      queries.push(`server:${selector}`)
      if (input.serverStatus === 'deleted' || !selectedByLabel(selector, input.label)) return []
      const match = { ...runningServer(7), status: input.serverStatus, labels: input.label }
      return selector === labelById
        ? [match]
        : [
            { ...match, id: 999, labels: { ...match.labels, [MACHINE_ID_LABEL_KEY]: unrelatedId } },
            match,
          ]
    },
    listImagesByLabel: async (selector) => {
      queries.push(`image:${selector}`)
      expect(selector.endsWith(`,${PURPOSE_LABEL_KEY}=sleep`)).toBe(true)
      if (!selectedByLabel(selector, input.label)) return []
      return [{ ...snapshots[0]!, labels: { ...snapshots[0]!.labels, ...input.label } }]
    },
    listPrimaryIpsByLabel: async (selector) => {
      queries.push(`ip:${selector}`)
      const labels = input.ipLabel ?? input.label
      return selectedByLabel(selector, labels) ? primaryIps.map((ip) => ({ ...ip, labels })) : []
    },
    powerOnServer: async (id) => {
      poweredOn.push(id)
      return { id: 9, status: 'success' }
    },
    getServer: async (id) => runningServer(id),
    listSshKeyIds: async () => [],
    createServer: async (data) => {
      writes.push(data)
      return { server: runningServer(77), action: { id: 9, status: 'success' } }
    },
  })
  const requestedNames: string[] = []
  const dependencies: NonNullable<Parameters<typeof machineWake>[1]> = {
    client,
    wait: async () => {},
    probePort: async (host) => host === '192.0.2.3',
    pollAttempts: 1,
    resolveName: async (name) => {
      requestedNames.push(name)
      return {
        status: 'found',
        machineId: wakeId,
        shortName: input.shortName,
        claimedNames: [oldName, input.shortName],
      }
    },
  }
  return { dependencies, queries, writes, poweredOn, requestedNames }
}

const typedNames = [
  {
    typed: wakeId,
    shortName: oldName,
    recordNames: [],
    recreatedName: oldName,
    nameSelector: null,
  },
  {
    typed: oldName,
    shortName: oldName,
    recordNames: [oldName],
    recreatedName: oldName,
    nameSelector: `${MACHINE_LABEL_KEY}=${oldName}`,
  },
  {
    typed: oldName,
    shortName: newName,
    recordNames: [oldName],
    recreatedName: newName,
    nameSelector: `${MACHINE_LABEL_KEY} in (${newName},${oldName})`,
  },
  {
    typed: newName,
    shortName: newName,
    recordNames: [newName],
    recreatedName: newName,
    nameSelector: `${MACHINE_LABEL_KEY} in (${newName},${oldName})`,
  },
]

for (const status of ['running', 'off', 'deleted'] as const) {
  test(`wakes a ${status} machine by UUID and both short names across a rename`, async () => {
    for (const { typed, shortName, recordNames, recreatedName, nameSelector } of typedNames) {
      const f = wakeInventory({
        serverStatus: status,
        label: {
          [MACHINE_ID_LABEL_KEY]: wakeId,
          [MACHINE_LABEL_KEY]: oldName,
          [PURPOSE_LABEL_KEY]: 'sleep',
          firewall: 'ssh-only',
        },
        shortName,
        legacySelector: nameSelector ?? undefined,
      })
      const result = await machineWake(typed, f.dependencies)
      expect(result).toMatchObject({
        branch: { running: 'already-running', off: 'powered-on', deleted: 'recreated' }[status],
        serverId: status === 'deleted' ? 77 : 7,
      })
      expect(f.requestedNames).toEqual(recordNames)
      expect(f.poweredOn).toEqual(status === 'off' ? [7] : [])
      expect(f.queries[0]).toBe(`server:${labelById}`)
      if (status === 'deleted') {
        expect(f.queries.slice(1)).toEqual([
          ...(nameSelector ? [`server:${nameSelector}`] : []),
          `image:${labelById},${PURPOSE_LABEL_KEY}=sleep`,
          `image:${nameSelector ?? `${MACHINE_LABEL_KEY}=${oldName}`},${PURPOSE_LABEL_KEY}=sleep`,
          `ip:${labelById}`,
        ])
        expect(f.writes[0]?.name).toBe(recreatedName)
        expect(f.writes[0]?.labels).toEqual({
          [MACHINE_ID_LABEL_KEY]: wakeId,
          [MACHINE_LABEL_KEY]: recreatedName,
          firewall: 'ssh-only',
        })
      } else {
        expect(f.queries.slice(1)).toEqual(status === 'off' ? [`ip:${labelById}`] : [])
      }
    }
  })
}

test('both names find a legacy inventory after rename and reject another UUID under the old label', async () => {
  const legacySelector = `${MACHINE_LABEL_KEY} in (${newName},${oldName})`
  for (const typed of [newName, oldName]) {
    for (const status of ['running', 'off', 'deleted'] as const) {
      const f = wakeInventory({
        serverStatus: status,
        label: { [MACHINE_LABEL_KEY]: oldName },
        shortName: newName,
        legacySelector,
      })
      expect((await machineWake(typed, f.dependencies)).serverId).toBe(
        status === 'deleted' ? 77 : 7,
      )
      expect(f.queries.slice(0, 2)).toEqual([`server:${labelById}`, `server:${legacySelector}`])
      if (status === 'deleted') {
        expect(f.writes[0]).toMatchObject({
          labels: { [MACHINE_ID_LABEL_KEY]: wakeId, [MACHINE_LABEL_KEY]: newName },
        })
      }
    }
  }
})

test('a UUID uses the snapshot name for legacy IPs and recreates a nameless snapshot with its ID', async () => {
  const legacy = wakeInventory({
    serverStatus: 'deleted',
    label: { [MACHINE_ID_LABEL_KEY]: wakeId, [MACHINE_LABEL_KEY]: oldName },
    ipLabel: { [MACHINE_LABEL_KEY]: oldName },
    shortName: newName,
  })
  await machineWake(wakeId, legacy.dependencies)
  expect(legacy.queries.slice(-2)).toEqual([
    `ip:${labelById}`,
    `ip:${MACHINE_LABEL_KEY}=${oldName}`,
  ])

  const nameless = wakeInventory({
    serverStatus: 'deleted',
    label: { [MACHINE_ID_LABEL_KEY]: wakeId },
    shortName: newName,
  })
  await machineWake(wakeId, nameless.dependencies)
  expect(nameless.writes[0]).toMatchObject({
    name: `${PLATFORM_SLUG}-${wakeId.slice(0, 8)}`,
    labels: { [MACHINE_ID_LABEL_KEY]: wakeId },
  })
  expect(nameless.writes[0]?.labels?.[MACHINE_LABEL_KEY]).toBeUndefined()
})

test('a newest snapshot that never boots falls back to an older one labeled only by name', async () => {
  const newest = {
    ...snapshots[0]!,
    id: 20,
    labels: {
      ...snapshots[0]!.labels,
      [MACHINE_ID_LABEL_KEY]: wakeId,
      [MACHINE_LABEL_KEY]: oldName,
    },
  }
  const older = {
    ...snapshots[0]!,
    id: 10,
    created: '2020-01-01T00:00:00Z',
    labels: { ...snapshots[0]!.labels, [MACHINE_LABEL_KEY]: oldName },
  }
  const foreign = {
    ...older,
    id: 30,
    labels: { ...older.labels, [MACHINE_ID_LABEL_KEY]: unrelatedId },
  }
  const tried: number[] = []
  const client = fakeClient({
    getServersByLabel: async () => [],
    listImagesByLabel: async (selector) =>
      selector.startsWith(labelById) ? [newest] : [foreign, newest, older],
    listPrimaryIpsByLabel: async () => primaryIps,
    listSshKeyIds: async () => [],
    createServer: async ({ imageId }) => {
      tried.push(imageId)
      return { server: runningServer(imageId * 10), action: { id: 1, status: 'success' } }
    },
    getServer: async (id) => runningServer(id),
    deleteServer: async () => {},
  })
  await expect(
    machineWake(wakeId, {
      client,
      wait: async () => {},
      probePort: async () => false,
      pollAttempts: 1,
      resolveName: async () => ({ status: 'unknown' }),
    }),
  ).rejects.toThrow('snapshots 20 and 10')
  expect(tried).toEqual([20, 10])
})

test('name fallback distinguishes an older record from an unknown name and leaves UUID wake offline', async () => {
  const client = fakeClient({
    getServersByLabel: async () => [],
    listImagesByLabel: async () => [],
  })
  const dependencies = { client, wait: async () => {}, probePort: async () => true }
  const oldRecord = recordMachineClient((path, options) =>
    recordApiRequest(
      path,
      options,
      { token: () => 'fixture-token', tokenAsync: async () => 'fixture-token' },
      (async () =>
        Response.json({ error: 'not found' }, { status: 404 })) as unknown as typeof fetch,
      () => {},
      'https://record.example.test',
    ),
  )
  await expect(
    machineWake(oldName, { ...dependencies, resolveName: oldRecord.resolveMachineName! }),
  ).rejects.toThrow('the record could not be read: not found')
  await expect(
    machineWake(oldName, {
      ...dependencies,
      resolveName: async () => ({ status: 'unknown' }),
    }),
  ).rejects.toThrow(`machine name ${oldName} is unknown`)
  await expect(
    machineWake(wakeId, {
      ...dependencies,
      resolveName: async () => {
        throw new Error('record must not be read')
      },
    }),
  ).rejects.toThrow(`retry with the short name or run ${PLATFORM_SLUG} machine update`)
})

test('unknown names can recreate by legacy label, while ambiguity and retirement refuse before provider lookup', async () => {
  const f = wakeInventory({
    serverStatus: 'deleted',
    label: { [MACHINE_LABEL_KEY]: oldName },
    shortName: newName,
  })
  for (const status of ['ambiguous', 'retired'] as const) {
    await expect(
      machineWake(oldName, {
        ...f.dependencies,
        resolveName: async () => ({ status, reason: `fixture is ${status}` }),
      }),
    ).rejects.toThrow(`fixture is ${status}`)
    expect(f.queries).toEqual([])
  }
  await machineWake(oldName, {
    ...f.dependencies,
    resolveName: async () => ({ status: 'unknown' }),
  })
  expect(f.writes[0]?.labels).toEqual({ [MACHINE_LABEL_KEY]: oldName })
})
