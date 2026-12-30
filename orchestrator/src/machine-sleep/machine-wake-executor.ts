// concern: machine wake sequence executor
/** Applies the pure wake decision through injected provider, wait, and TCP-probe ports. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  HetznerApiError,
  type HetznerClient,
  type HetznerImage,
  type HetznerPrimaryIp,
  type HetznerServer,
} from './hetzner-client.ts'
import { listMachineSleepSnapshots } from './machine-sleep-snapshots.ts'
import {
  decideWakeFromServers,
  decideWakeFromSnapshots,
  type ServerWakeDecision,
  type SnapshotWakeDecision,
} from './machine-wake-decision.ts'
import { findWakeResources, recreatedServerIdentity } from './machine-wake-resources.ts'
import { type WakeTarget, wakeTargetNames } from './machine-wake-target.ts'

const POLL_INTERVAL_MS = 5_000
const PRIMARY_IP_WAIT_SECONDS = 180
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

function createServerInput(
  target: WakeTarget,
  snapshot: HetznerImage,
  ips: ReturnType<typeof requiredPrimaryIps>,
  sshKeyIds: number[],
): Parameters<HetznerClient['createServer']>[0] {
  return {
    ...recreatedServerIdentity(target, snapshot),
    serverType: requiredSnapshotLabel(snapshot, 'server-type'),
    location: requiredSnapshotLabel(snapshot, 'location'),
    imageId: snapshot.id,
    ipv4Id: ips.ipv4.id,
    ipv6Id: ips.ipv6.id,
    sshKeyIds,
    userData: CLOUD_INIT_KEEP_HOST_KEYS,
  }
}

async function tryCreateServer(
  client: HetznerClient,
  input: Parameters<HetznerClient['createServer']>[0],
): Promise<HetznerServer | null> {
  try {
    return (await client.createServer(input)).server
  } catch (error) {
    if (error instanceof HetznerApiError && error.code === 'primary_ip_assigned') return null
    throw error
  }
}

type PrimaryIpRetry = { deadline?: number }
type ExistingWakeDecision = Exclude<
  ServerWakeDecision | SnapshotWakeDecision,
  { kind: 'deleting' | 'recreate' }
>

async function decideFromWakeServers(
  target: WakeTarget,
  client: HetznerClient,
): Promise<ServerWakeDecision | null> {
  const servers = await findWakeResources(target, (selector) => client.getServersByLabel(selector))
  return decideWakeFromServers({ machineName: target.requested, servers })
}

function refusePrimaryIpWait(target: WakeTarget): never {
  refusal(
    `the primary IPs for ${target.requested} remained assigned for ${PRIMARY_IP_WAIT_SECONDS} seconds`,
    retryRemedy(target.requested),
  )
}

async function waitForWakeDecision(
  target: WakeTarget,
  dependencies: MachineWakeExecutorDependencies,
  retry: PrimaryIpRetry,
): Promise<ExistingWakeDecision | null> {
  const { client, wait, now = () => performance.now() } = dependencies
  retry.deadline ??= now() + PRIMARY_IP_WAIT_SECONDS * 1_000
  for (;;) {
    const remaining = retry.deadline - now()
    if (remaining <= 0) refusePrimaryIpWait(target)
    await wait(Math.min(POLL_INTERVAL_MS, remaining))
    if (now() >= retry.deadline) refusePrimaryIpWait(target)
    const decision = await decideFromWakeServers(target, client)
    if (now() >= retry.deadline) refusePrimaryIpWait(target)
    if (decision?.kind !== 'deleting') return decision
  }
}

async function createOrJoin(
  target: WakeTarget,
  input: Parameters<HetznerClient['createServer']>[0],
  dependencies: MachineWakeExecutorDependencies,
  retry: PrimaryIpRetry,
): Promise<{ created: HetznerServer } | { existing: ExistingWakeDecision }> {
  const { client } = dependencies
  for (;;) {
    const created = await tryCreateServer(client, input)
    if (created) return { created }

    const decision = await waitForWakeDecision(target, dependencies, retry)
    if (decision) return { existing: decision }
  }
}

async function waitForRecreatedServer(
  target: WakeTarget,
  serverId: number,
  host: string,
  dependencies: MachineWakeExecutorDependencies,
): Promise<boolean> {
  try {
    await waitForRunning(target.requested, serverId, dependencies)
    await waitForSsh(target.requested, serverId, host, dependencies)
    return true
  } catch (error) {
    if (!(error instanceof MachineWakeTimeout)) throw error
    await dependencies.client.deleteServer(serverId)
    return false
  }
}

async function decideWakeFromProvider(
  target: WakeTarget,
  dependencies: MachineWakeExecutorDependencies,
  retry: PrimaryIpRetry,
) {
  const { client } = dependencies
  const found = await decideFromWakeServers(target, client)
  const decision =
    found?.kind === 'deleting' ? await waitForWakeDecision(target, dependencies, retry) : found
  if (decision) return decision
  const snapshots = await listMachineSleepSnapshots(
    client,
    target.machineId,
    wakeTargetNames(target),
  )
  return decideWakeFromSnapshots({ machineName: target.requested, snapshots })
}

async function waitForExistingSsh(
  target: WakeTarget,
  server: HetznerServer,
  dependencies: MachineWakeExecutorDependencies,
): Promise<void> {
  const machineName = target.requested
  const ipv4 = server.public_net.ipv4
  if (!ipv4)
    refusal(
      `server ${server.id} is missing its IPv4 primary IP`,
      conflictingResourcesRemedy(machineName),
    )
  const ips = await findWakeResources(
    target,
    (selector) => dependencies.client.listPrimaryIpsByLabel(selector),
    server.labels,
  )
  const address = ips.find(({ id }) => id === ipv4.id)?.ip
  if (!address)
    refusal(
      `machine ${machineName} is missing its kept IPv4 primary IP`,
      conflictingResourcesRemedy(machineName),
    )
  await waitForSsh(machineName, server.id, address, dependencies)
}

function refuseWake(
  decision: Extract<ExistingWakeDecision, { kind: 'refuse' }>,
  target: WakeTarget,
): never {
  const { requested, lookupFailure } = target
  if (decision.cause === 'duplicate-servers')
    refusal(decision.reason, conflictingResourcesRemedy(requested))
  if (decision.cause === 'unsettled-status')
    refusal(decision.reason, `retry machine wake ${requested} once the server settles`)
  if (target.machineId && !target.shortName)
    refusal(
      decision.reason,
      `retry with the short name or run ${PLATFORM_SLUG} machine update on that machine once it is awake`,
    )
  refusal(
    lookupFailure ? `${decision.reason}; ${lookupFailure}` : decision.reason,
    `check the machine name or create a sleep snapshot, then retry machine wake ${requested}`,
  )
}

async function executeExistingWake(
  target: WakeTarget,
  decision: ExistingWakeDecision,
  dependencies: MachineWakeExecutorDependencies,
  startedAt: number,
  waited: boolean,
): Promise<MachineWakeExecutionResult> {
  if (decision.kind === 'refuse') refuseWake(decision, target)
  if (decision.kind === 'running') {
    if (waited) await waitForExistingSsh(target, decision.server, dependencies)
    return {
      branch: 'already-running',
      serverId: decision.server.id,
      elapsedMs: (dependencies.now ?? Date.now)() - startedAt,
    }
  }
  if (decision.kind === 'power-on') await dependencies.client.powerOnServer(decision.server.id)
  await waitForRunning(target.requested, decision.server.id, dependencies)
  await waitForExistingSsh(target, decision.server, dependencies)
  return {
    branch: 'powered-on',
    serverId: decision.server.id,
    elapsedMs: (dependencies.now ?? Date.now)() - startedAt,
  }
}

async function wakeFromSnapshots(
  target: WakeTarget,
  snapshots: HetznerImage[],
  dependencies: MachineWakeExecutorDependencies,
  startedAt: number,
  retry: PrimaryIpRetry,
): Promise<MachineWakeExecutionResult> {
  const machineName = target.requested
  let sshKeyIds: number[] | undefined
  const attempted: number[] = []
  for (const snapshot of snapshots.slice(0, 2)) {
    const ips = requiredPrimaryIps(
      machineName,
      await findWakeResources(
        target,
        (selector) => dependencies.client.listPrimaryIpsByLabel(selector),
        snapshot.labels,
      ),
    )
    sshKeyIds ??= await dependencies.client.listSshKeyIds()
    const creation = await createOrJoin(
      target,
      createServerInput(target, snapshot, ips, sshKeyIds),
      dependencies,
      retry,
    )
    if ('existing' in creation)
      return executeExistingWake(target, creation.existing, dependencies, startedAt, true)
    attempted.push(snapshot.id)
    if (await waitForRecreatedServer(target, creation.created.id, ips.ipv4.ip, dependencies)) {
      return {
        branch: 'recreated',
        serverId: creation.created.id,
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

export async function executeMachineWake(
  target: WakeTarget,
  dependencies: MachineWakeExecutorDependencies,
): Promise<MachineWakeExecutionResult> {
  const startedAt = (dependencies.now ?? Date.now)()
  const retry: PrimaryIpRetry = {}
  const decision = await decideWakeFromProvider(target, dependencies, retry)
  if (decision.kind !== 'recreate')
    return executeExistingWake(
      target,
      decision,
      dependencies,
      startedAt,
      retry.deadline !== undefined,
    )
  return wakeFromSnapshots(target, decision.snapshots, dependencies, startedAt, retry)
}
