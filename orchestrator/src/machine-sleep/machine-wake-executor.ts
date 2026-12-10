// concern: machine wake sequence executor
/** Applies the pure wake decision through injected provider, wait, and TCP-probe ports. */

import type {
  HetznerClient,
  HetznerImage,
  HetznerPrimaryIp,
  HetznerServer,
} from './hetzner-client.ts'
import { MACHINE_LABEL_KEY, PURPOSE_LABEL_KEY } from './machine-sleep-executor.ts'
import { decideMachineWake } from './machine-wake-decision.ts'

const POLL_INTERVAL_MS = 5_000
const POLL_ATTEMPTS = 36
const SSH_POLL_ATTEMPTS = 23
const SSH_PROBE_TIMEOUT_MS = 3_000
const CLOUD_INIT_KEEP_HOST_KEYS = '#cloud-config\nssh_deletekeys: false\n'

export type MachineWakeExecutorDependencies = {
  client: HetznerClient
  wait: (milliseconds: number) => Promise<void>
  probePort: (host: string, port: number, timeoutMs: number) => Promise<boolean>
  now?: () => number
  pollAttempts?: number
}

export type MachineWakeExecutionResult = {
  branch: 'already-running' | 'powered-on' | 'recreated'
  serverId: number
  snapshotId?: number
  elapsedMs: number
}

class MachineWakeTimeout extends Error {}

function refusal(reason: string, remedy: string): never {
  throw new Error(`${reason}; ${remedy}`)
}

function retryRemedy(machineName: string): string {
  return `retry machine wake ${machineName}`
}

function conflictingResourcesRemedy(machineName: string): string {
  return `clear the conflicting Hetzner resources, then retry machine wake ${machineName}`
}

async function waitForRunning(
  machineName: string,
  serverId: number,
  dependencies: MachineWakeExecutorDependencies,
): Promise<void> {
  const attempts = dependencies.pollAttempts ?? POLL_ATTEMPTS
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if ((await dependencies.client.getServer(serverId)).status === 'running') return
    if (attempt + 1 < attempts) await dependencies.wait(POLL_INTERVAL_MS)
  }
  throw new MachineWakeTimeout(
    `server ${serverId} did not become running within 180 seconds; ${retryRemedy(machineName)}`,
  )
}

async function waitForSsh(
  machineName: string,
  serverId: number,
  host: string,
  dependencies: MachineWakeExecutorDependencies,
): Promise<void> {
  const attempts = dependencies.pollAttempts ?? SSH_POLL_ATTEMPTS
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await dependencies.probePort(host, 22, SSH_PROBE_TIMEOUT_MS)) return
    if (attempt + 1 < attempts) await dependencies.wait(POLL_INTERVAL_MS)
  }
  throw new MachineWakeTimeout(
    `server ${serverId} did not answer on port 22 within 180 seconds; ${retryRemedy(machineName)}`,
  )
}

function requiredPrimaryIps(machineName: string, ips: readonly HetznerPrimaryIp[]) {
  const ipv4 = ips.find(({ type }) => type === 'ipv4')
  const ipv6 = ips.find(({ type }) => type === 'ipv6')
  if (!ipv4)
    refusal(
      `machine ${machineName} is missing its kept IPv4 primary IP`,
      conflictingResourcesRemedy(machineName),
    )
  if (!ipv6)
    refusal(
      `machine ${machineName} is missing its kept IPv6 primary IP`,
      conflictingResourcesRemedy(machineName),
    )
  return { ipv4, ipv6 }
}

function requiredSnapshotLabel(snapshot: HetznerImage, label: 'server-type' | 'location'): string {
  const value = snapshot.labels[label]
  if (!value)
    refusal(
      `sleep snapshot ${snapshot.id} is missing its ${label} label`,
      `add the ${label} label to snapshot ${snapshot.id}, then retry machine wake`,
    )
  return value
}

async function recreateFromSnapshot(
  machineName: string,
  snapshot: HetznerImage,
  ips: ReturnType<typeof requiredPrimaryIps>,
  sshKeyIds: number[],
  dependencies: MachineWakeExecutorDependencies,
): Promise<{ serverId: number; ready: boolean }> {
  const created = await dependencies.client.createServer({
    name: machineName,
    serverType: requiredSnapshotLabel(snapshot, 'server-type'),
    location: requiredSnapshotLabel(snapshot, 'location'),
    imageId: snapshot.id,
    ipv4Id: ips.ipv4.id,
    ipv6Id: ips.ipv6.id,
    sshKeyIds,
    labels: { [MACHINE_LABEL_KEY]: machineName },
    userData: CLOUD_INIT_KEEP_HOST_KEYS,
  })
  try {
    await waitForRunning(machineName, created.server.id, dependencies)
    await waitForSsh(machineName, created.server.id, ips.ipv4.ip, dependencies)
    return { serverId: created.server.id, ready: true }
  } catch (error) {
    if (!(error instanceof MachineWakeTimeout)) throw error
    await dependencies.client.deleteServer(created.server.id)
    return { serverId: created.server.id, ready: false }
  }
}

async function decideWakeFromProvider(machineName: string, client: HetznerClient) {
  const servers = await client.getServersByLabel(`${MACHINE_LABEL_KEY}=${machineName}`)
  if (servers.length !== 0) return decideMachineWake({ machineName, servers })
  const snapshots = await client.listImagesByLabel(
    `${MACHINE_LABEL_KEY}=${machineName},${PURPOSE_LABEL_KEY}=sleep`,
  )
  return decideMachineWake({ machineName, servers, snapshots })
}

async function wakeExistingServer(
  machineName: string,
  server: HetznerServer,
  powerOn: boolean,
  dependencies: MachineWakeExecutorDependencies,
): Promise<void> {
  if (powerOn) await dependencies.client.powerOnServer(server.id)
  await waitForRunning(machineName, server.id, dependencies)
  const ipv4 = server.public_net.ipv4
  if (!ipv4)
    refusal(
      `server ${server.id} is missing its IPv4 primary IP`,
      conflictingResourcesRemedy(machineName),
    )
  const ips = await dependencies.client.listPrimaryIpsByLabel(`${MACHINE_LABEL_KEY}=${machineName}`)
  const address = ips.find(({ id }) => id === ipv4.id)?.ip
  if (!address)
    refusal(
      `machine ${machineName} is missing its kept IPv4 primary IP`,
      conflictingResourcesRemedy(machineName),
    )
  await waitForSsh(machineName, server.id, address, dependencies)
}

export async function executeMachineWake(
  machineName: string,
  dependencies: MachineWakeExecutorDependencies,
): Promise<MachineWakeExecutionResult> {
  const startedAt = (dependencies.now ?? Date.now)()
  const decision = await decideWakeFromProvider(machineName, dependencies.client)
  if (decision.kind === 'refuse') {
    if (decision.reason.startsWith('more than one server'))
      refusal(decision.reason, conflictingResourcesRemedy(machineName))
    if (decision.reason.startsWith('server '))
      refusal(decision.reason, `retry machine wake ${machineName} once the server settles`)
    refusal(
      decision.reason,
      `check the machine name or create a sleep snapshot, then retry machine wake ${machineName}`,
    )
  }
  if (decision.kind === 'running') {
    return {
      branch: 'already-running',
      serverId: decision.server.id,
      elapsedMs: (dependencies.now ?? Date.now)() - startedAt,
    }
  }
  if (decision.kind === 'power-on' || decision.kind === 'wait') {
    await wakeExistingServer(
      machineName,
      decision.server,
      decision.kind === 'power-on',
      dependencies,
    )
    return {
      branch: 'powered-on',
      serverId: decision.server.id,
      elapsedMs: (dependencies.now ?? Date.now)() - startedAt,
    }
  }

  const ips = requiredPrimaryIps(
    machineName,
    await dependencies.client.listPrimaryIpsByLabel(`${MACHINE_LABEL_KEY}=${machineName}`),
  )
  const sshKeyIds = await dependencies.client.listSshKeyIds()
  const attempted: number[] = []
  for (const snapshot of decision.snapshots.slice(0, 2)) {
    attempted.push(snapshot.id)
    const created = await recreateFromSnapshot(machineName, snapshot, ips, sshKeyIds, dependencies)
    if (created.ready) {
      return {
        branch: 'recreated',
        serverId: created.serverId,
        snapshotId: snapshot.id,
        elapsedMs: (dependencies.now ?? Date.now)() - startedAt,
      }
    }
  }
  if (attempted.length < 2)
    refusal(
      `server recreated from snapshot ${attempted[0]} did not answer on port 22 and no previous snapshot exists`,
      retryRemedy(machineName),
    )
  refusal(
    `servers recreated from snapshots ${attempted[0]} and ${attempted[1]} did not answer on port 22`,
    retryRemedy(machineName),
  )
}
