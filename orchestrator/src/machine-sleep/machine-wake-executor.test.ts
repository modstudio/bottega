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
    created.map(({ imageId, ipv4Id, ipv6Id, sshKeyIds, userData }) => ({
      imageId,
      ipv4Id,
      ipv6Id,
      sshKeyIds,
      userData,
    })),
  ).toEqual([
    {
      imageId: 20,
      ipv4Id: 3,
      ipv6Id: 4,
      sshKeyIds: [8, 9],
      userData: '#cloud-config\nssh_deletekeys: false\n',
    },
    {
      imageId: 10,
      ipv4Id: 3,
      ipv6Id: 4,
      sshKeyIds: [8, 9],
      userData: '#cloud-config\nssh_deletekeys: false\n',
    },
  ])
  expect(deletedServers).toEqual([200])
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
