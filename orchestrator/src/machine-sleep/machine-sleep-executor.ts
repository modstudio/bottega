// concern: machine sleep sequence executor
/** Applies the pure sleep order through injected provider and quiesce ports. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SessionBriefStepResult } from '../session/session-brief-step.ts'
import type { HetznerClient, HetznerImage } from './hetzner-client.ts'
import { machineLabels, PURPOSE_LABEL_KEY } from './machine-resource-labels.ts'
import { requireValidSnapshotRetention } from './machine-sleep-config.ts'
import { snapshotsToDelete } from './machine-sleep-plan.ts'
import { listMachineSleepSnapshots } from './machine-sleep-snapshots.ts'

export type QuiescedResources = { userUnits: string[]; composeStacks: string[] }

export type MachineSleepExecutorDependencies = {
  client: HetznerClient
  briefSessions: () => Promise<SessionBriefStepResult>
  quiesce: () => Promise<QuiescedResources>
  restore: (resources: QuiescedResources) => Promise<void>
  wait: (milliseconds: number) => Promise<void>
  confirmationAttempts?: number
}

export type MachineSleepExecutionInput = {
  machineName: string
  machineId: string
  formerNames: readonly string[]
  keepSnapshots: number
}

export type MachineSleepExecutionResult =
  | { status: 'deleted'; snapshotId: number }
  | { status: 'kept'; error: string }

async function confirmSnapshot(
  client: HetznerClient,
  actionId: number,
  imageId: number,
  attempts: number,
  wait: (milliseconds: number) => Promise<void>,
): Promise<HetznerImage> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const action = await client.getAction(actionId)
    if (action.status === 'error') throw new Error(`snapshot action ${actionId} failed`)
    if (action.status === 'success') {
      const image = await client.getImage(imageId)
      if (image.status === 'available') return image
    }
    if (attempt + 1 < attempts) await wait(2_000)
  }
  throw new Error(`snapshot ${imageId} was not confirmed available within the bounded wait`)
}

async function cleanupUnconfirmedSnapshot(
  client: HetznerClient,
  snapshotId: number | null,
): Promise<string> {
  if (snapshotId === null) return ''
  try {
    await client.deleteImage(snapshotId)
    return `; unconfirmed snapshot ${snapshotId} deletion succeeded`
  } catch (cleanupError) {
    return `; unconfirmed snapshot ${snapshotId} deletion failed: ${String(cleanupError)}`
  }
}

export async function executeMachineSleep(
  input: MachineSleepExecutionInput,
  dependencies: MachineSleepExecutorDependencies,
): Promise<MachineSleepExecutionResult> {
  requireValidSnapshotRetention(input.keepSnapshots)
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
  let stopped: QuiescedResources | null = null
  let unconfirmedSnapshotId: number | null = null
  try {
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
        ...labels,
        [PURPOSE_LABEL_KEY]: 'sleep',
        'server-type': server.server_type.name,
        location: server.location.name,
      },
    })
    unconfirmedSnapshotId = created.image.id
    const confirmed = await confirmSnapshot(
      dependencies.client,
      created.action.id,
      created.image.id,
      dependencies.confirmationAttempts ?? 60,
      dependencies.wait,
    )
    unconfirmedSnapshotId = null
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
    const cleanupReport = await cleanupUnconfirmedSnapshot(
      dependencies.client,
      unconfirmedSnapshotId,
    )
    if (stopped) {
      try {
        await dependencies.restore(stopped)
      } catch (restoreError) {
        return {
          status: 'kept',
          error: `${String(error)}${cleanupReport}; restore failed: ${String(restoreError)}`,
        }
      }
    }
    const errorMessage = error instanceof Error ? error.message : String(error)
    return { status: 'kept', error: `${errorMessage}${cleanupReport}` }
  }
}
