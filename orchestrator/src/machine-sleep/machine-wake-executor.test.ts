import { expect, test } from 'bun:test'
import type { HetznerClient, HetznerImage, HetznerServer } from './hetzner-client.ts'
import { executeMachineWake } from './machine-wake-executor.ts'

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
  } as HetznerClient
}

test('an already-running machine returns after exactly one provider read', async () => {
  let reads = 0
  const result = await executeMachineWake('linux-1', {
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
  const result = await executeMachineWake('linux-1', {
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
  const result = await executeMachineWake('linux-1', {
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
    const result = await executeMachineWake('linux-1', {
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
    executeMachineWake('linux-1', {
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
    executeMachineWake('linux-1', {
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
    executeMachineWake('linux-1', {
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
    executeMachineWake('linux-1', {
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
    executeMachineWake('linux-1', {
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
    executeMachineWake('linux-1', {
      client: fakeClient({ ...base, listPrimaryIpsByLabel: async () => [primaryIps[0]!] }),
      wait: async () => {},
      probePort: async () => false,
    }),
  ).rejects.toThrow('missing its kept IPv6 primary IP')

  const deleted: number[] = []
  await expect(
    executeMachineWake('linux-1', {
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
