// concern: machine wake sequence executor
/** Applies the pure wake decision through injected provider, wait, and TCP-probe ports. */

import type { HetznerClient, HetznerImage, HetznerPrimaryIp } from './hetzner-client.ts'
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

function refusal(reason: string): never {
  throw new Error(`${reason}; clear the conflicting Hetzner resources, then retry machine wake`)
}

async function waitForRunning(
  serverId: number,
  dependencies: MachineWakeExecutorDependencies,
): Promise<void> {
  const attempts = dependencies.pollAttempts ?? POLL_ATTEMPTS
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if ((await dependencies.client.getServer(serverId)).status === 'running') return
    if (attempt + 1 < attempts) await dependencies.wait(POLL_INTERVAL_MS)
  }
  refusal(`server ${serverId} did not become running within 180 seconds`)
}

async function waitForSsh(
  host: string,
  dependencies: MachineWakeExecutorDependencies,
): Promise<boolean> {
  const attempts = dependencies.pollAttempts ?? SSH_POLL_ATTEMPTS
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await dependencies.probePort(host, 22, SSH_PROBE_TIMEOUT_MS)) return true
    if (attempt + 1 < attempts) await dependencies.wait(POLL_INTERVAL_MS)
  }
  return false
}

function requiredPrimaryIps(machineName: string, ips: readonly HetznerPrimaryIp[]) {
  const ipv4 = ips.find(({ type }) => type === 'ipv4')
  const ipv6 = ips.find(({ type }) => type === 'ipv6')
  if (!ipv4) refusal(`machine ${machineName} is missing its kept IPv4 primary IP`)
  if (!ipv6) refusal(`machine ${machineName} is missing its kept IPv6 primary IP`)
  return { ipv4, ipv6 }
}

function requiredSnapshotLabel(snapshot: HetznerImage, label: 'server-type' | 'location'): string {
  const value = snapshot.labels[label]
  if (!value) refusal(`sleep snapshot ${snapshot.id} is missing its ${label} label`)
  return value
}

async function recreateFromSnapshot(
  machineName: string,
  snapshot: HetznerImage,
  ips: ReturnType<typeof requiredPrimaryIps>,
  sshKeyIds: number[],
  dependencies: MachineWakeExecutorDependencies,
): Promise<{ serverId: number; sshReady: boolean; deleted: boolean }> {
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
    await waitForRunning(created.server.id, dependencies)
    return {
      serverId: created.server.id,
      sshReady: await waitForSsh(ips.ipv4.ip, dependencies),
      deleted: false,
    }
  } catch {
    await dependencies.client.deleteServer(created.server.id)
    return { serverId: created.server.id, sshReady: false, deleted: true }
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

export async function executeMachineWake(
  machineName: string,
  dependencies: MachineWakeExecutorDependencies,
): Promise<MachineWakeExecutionResult> {
  const startedAt = (dependencies.now ?? Date.now)()
  const decision = await decideWakeFromProvider(machineName, dependencies.client)
  if (decision.kind === 'refuse') refusal(decision.reason)
  if (decision.kind === 'running') {
    return {
      branch: 'already-running',
      serverId: decision.server.id,
      elapsedMs: (dependencies.now ?? Date.now)() - startedAt,
    }
  }
  if (decision.kind === 'power-on') {
    await dependencies.client.powerOnServer(decision.server.id)
    await waitForRunning(decision.server.id, dependencies)
    const ipv4 = decision.server.public_net.ipv4
    if (!ipv4) refusal(`server ${decision.server.id} is missing its IPv4 primary IP`)
    const ips = await dependencies.client.listPrimaryIpsByLabel(
      `${MACHINE_LABEL_KEY}=${machineName}`,
    )
    const address = ips.find(({ id }) => id === ipv4.id)?.ip
    if (!address) refusal(`machine ${machineName} is missing its kept IPv4 primary IP`)
    if (!(await waitForSsh(address, dependencies)))
      refusal(`server ${decision.server.id} did not answer on port 22 within 180 seconds`)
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
    if (created.sshReady) {
      return {
        branch: 'recreated',
        serverId: created.serverId,
        snapshotId: snapshot.id,
        elapsedMs: (dependencies.now ?? Date.now)() - startedAt,
      }
    }
    if (!created.deleted) await dependencies.client.deleteServer(created.serverId)
  }
  if (attempted.length < 2)
    refusal(
      `server recreated from snapshot ${attempted[0]} did not answer on port 22 and no previous snapshot exists`,
    )
  refusal(
    `servers recreated from snapshots ${attempted[0]} and ${attempted[1]} did not answer on port 22`,
  )
}
