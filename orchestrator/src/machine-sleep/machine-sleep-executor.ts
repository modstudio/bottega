// concern: machine sleep sequence executor
/** Applies the pure sleep order through injected provider and quiesce ports. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SessionBriefStepResult } from '../session/session-brief-step.ts'
import type { HetznerClient, HetznerImage } from './hetzner-client.ts'
import { machineLabels, PURPOSE_LABEL_KEY } from './machine-resource-labels.ts'
import { requireValidSnapshotRetention } from './machine-sleep-config.ts'
import type { MachineSleepVerdict } from './machine-sleep-decision.ts'
import { snapshotsToDelete } from './machine-sleep-plan.ts'
import { listMachineSleepSnapshots } from './machine-sleep-snapshots.ts'

const SNAPSHOT_WAIT_MINUTES = 30
const SNAPSHOT_POLL_MS = 5_000

export type QuiescedResources = { userUnits: string[]; composeStacks: string[] }

export type MachineSleepExecutorDependencies = {
  client: HetznerClient
  briefSessions: () => Promise<SessionBriefStepResult>
  quiesce: () => Promise<QuiescedResources>
  restore: (resources: QuiescedResources) => Promise<void>
  wait: (milliseconds: number) => Promise<void>
  now: () => number
  wallNow: () => number
  recheck: () => Promise<MachineSleepVerdict>
  hasRunSince: (boundaryMs: number) => boolean
}

export type MachineSleepExecutionInput = {
  machineName: string
  machineId: string
  formerNames: readonly string[]
  keepSnapshots: number
}

export type MachineSleepExecutionResult =
  | { status: 'deleted'; snapshotId: number }
  | { status: 'kept'; error: string; failure: boolean }

async function confirmSnapshot(
  { client, now, wait }: MachineSleepExecutorDependencies,
  actionId: number,
  imageId: number,
): Promise<HetznerImage> {
  const deadline = now() + SNAPSHOT_WAIT_MINUTES * 60_000
  while (now() < deadline) {
    const action = await client.getAction(actionId)
    if (action.status === 'error') throw new Error(`snapshot action ${actionId} failed`)
    if (action.status === 'success' && now() < deadline) {
      const image = await client.getImage(imageId)
      if (image.status === 'available' && now() < deadline) return image
    }
    const remaining = deadline - now()
    if (remaining > 0) await wait(Math.min(SNAPSHOT_POLL_MS, remaining))
  }
  throw new Error(
    `snapshot ${imageId} was not confirmed available within ${SNAPSHOT_WAIT_MINUTES} minutes`,
  )
}

async function cleanupSnapshot(
  client: HetznerClient,
  snapshotId: number | null,
  confirmed: boolean,
): Promise<{ message: string; failed: boolean }> {
  if (snapshotId === null) return { message: '', failed: false }
  const label = confirmed ? 'unused' : 'unconfirmed'
  try {
    await client.deleteImage(snapshotId)
    return { message: `; ${label} snapshot ${snapshotId} deletion succeeded`, failed: false }
  } catch (cleanupError) {
    return {
      message: `; ${label} snapshot ${snapshotId} deletion failed: ${String(cleanupError)}`,
      failed: true,
    }
  }
}

async function reportSessionBriefs(dependencies: MachineSleepExecutorDependencies): Promise<void> {
  try {
    const briefs = await dependencies.briefSessions()
    console.log(
      `session brief step: ${briefs.briefed.length} briefed, ${briefs.missing.length} missing, ${briefs.elapsedMs}ms elapsed`,
    )
    if (briefs.diagnostic) console.error(`session brief step: ${briefs.diagnostic}`)
  } catch (error) {
    console.error(
      `session brief step failed: ${error instanceof Error ? error.message : String(error)}; sleep will continue\nremedy: retry each missing session with ${PLATFORM_SLUG} session brief <session> after wake`,
    )
  }
}

async function keepServer(
  dependencies: MachineSleepExecutorDependencies,
  stopped: QuiescedResources | null,
  snapshotId: number | null,
  confirmed: boolean,
  error: string,
  failure: boolean,
): Promise<MachineSleepExecutionResult> {
  const cleanup = await cleanupSnapshot(dependencies.client, snapshotId, confirmed)
  let restore = ''
  if (stopped) {
    try {
      await dependencies.restore(stopped)
    } catch (restoreError) {
      restore = `; restore failed: ${String(restoreError)}`
      failure = true
    }
  }
  return {
    status: 'kept',
    failure: failure || cleanup.failed,
    error: `${error}${cleanup.message}${restore}`,
  }
}

async function recheckSleep(
  dependencies: MachineSleepExecutorDependencies,
  boundaryMs: number,
): Promise<MachineSleepVerdict> {
  const verdict = await dependencies.recheck()
  if (dependencies.hasRunSince(boundaryMs) && verdict.verdict === 'sleep') {
    return { verdict: 'keep', fact: 'live runs', reason: 'a run began during sleep preparation' }
  }
  return verdict
}

export async function executeMachineSleep(
  input: MachineSleepExecutionInput,
  dependencies: MachineSleepExecutorDependencies,
): Promise<MachineSleepExecutionResult> {
  requireValidSnapshotRetention(input.keepSnapshots)
  await reportSessionBriefs(dependencies)
  let stopped: QuiescedResources | null = null
  let disposableSnapshotId: number | null = null
  let snapshotConfirmed = false
  try {
    const boundaryMs = dependencies.wallNow()
    stopped = await dependencies.quiesce()
    const serverId = await dependencies.client.readOwnServerId()
    const server = await dependencies.client.getServer(serverId)
    const ipIds = [server.public_net.ipv4?.id, server.public_net.ipv6?.id].filter(
      (id): id is number => id !== undefined,
    )
    if (ipIds.length !== 2) throw new Error(`server ${serverId} does not have both primary IPs`)
    const labels = machineLabels(input.machineId, input.machineName)
    for (const id of ipIds) {
      const ip = await dependencies.client.getPrimaryIp(id)
      await dependencies.client.updatePrimaryIp(id, {
        autoDelete: false,
        labels: { ...ip.labels, ...labels },
      })
    }
    const created = await dependencies.client.createImage(serverId, {
      description: `Sleep snapshot for ${input.machineName}`,
      labels: {
        ...server.labels,
        ...labels,
        [PURPOSE_LABEL_KEY]: 'sleep',
        'server-type': server.server_type.name,
        location: server.location.name,
      },
    })
    disposableSnapshotId = created.image.id
    const confirmed = await confirmSnapshot(dependencies, created.action.id, created.image.id)
    snapshotConfirmed = true
    const verdict = await recheckSleep(dependencies, boundaryMs)
    if (verdict.verdict !== 'sleep') {
      return keepServer(
        dependencies,
        stopped,
        disposableSnapshotId,
        true,
        verdict.reason,
        verdict.verdict === 'report',
      )
    }
    disposableSnapshotId = null
    const snapshots = await listMachineSleepSnapshots(dependencies.client, input.machineId, [
      input.machineName,
      ...input.formerNames,
    ])
    for (const id of snapshotsToDelete(snapshots, confirmed.id, input.keepSnapshots)) {
      await dependencies.client.deleteImage(id)
    }
    await dependencies.client.deleteServer(serverId)
    return { status: 'deleted', snapshotId: confirmed.id }
  } catch (error) {
    return keepServer(
      dependencies,
      stopped,
      disposableSnapshotId,
      snapshotConfirmed,
      error instanceof Error ? error.message : String(error),
      true,
    )
  }
}
