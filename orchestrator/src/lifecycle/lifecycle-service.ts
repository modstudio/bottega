// concern: lifecycle-service
/** The single lifecycle entry point; adapters call the hosted record client through this port. */

import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { latestAttemptByStage, nextLifecycleAction } from './lifecycle-next.ts'

export type LifecycleShowResult = {
  change: LifecycleChangeRecord
  attempts: ReadonlyMap<LifecycleAttemptRecord['stage'], LifecycleAttemptRecord>
  resources: readonly import('../../../shared/lifecycle-contract.ts').LifecycleResourceRecord[]
} | null

async function readAll<T>(
  read: (after?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const items: T[] = []
  let after: string | undefined
  do {
    const page = await read(after)
    items.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after)
  return items
}

const claimMethods = (client: RecordLifecycleClient) => ({
  claims: (
    input: Parameters<RecordLifecycleClient['listLifecycleClaims']>[0],
    destination: Parameters<RecordLifecycleClient['listLifecycleClaims']>[1],
  ) => readAll((after) => client.listLifecycleClaims({ ...input, after }, destination)),
  takeClaim: client.takeLifecycleClaim,
  clearClaim: client.clearLifecycleClaim,
})

export function lifecycleService(client: RecordLifecycleClient) {
  return {
    open: client.openLifecycleChange,
    list: client.listLifecycleChanges,
    get: client.getLifecycleChange,
    attempts: (
      input: Parameters<RecordLifecycleClient['listLifecycleAttempts']>[0],
      destination: Parameters<RecordLifecycleClient['listLifecycleAttempts']>[1],
    ) => readAll((after) => client.listLifecycleAttempts({ ...input, after }, destination)),
    resources: (
      input: Parameters<RecordLifecycleClient['listLifecycleResources']>[0],
      destination: Parameters<RecordLifecycleClient['listLifecycleResources']>[1],
    ) => readAll((after) => client.listLifecycleResources({ ...input, after }, destination)),
    ...claimMethods(client),
    takeLease: client.takeLifecycleLease,
    renewLease: client.renewLifecycleLease,
    releaseLease: client.releaseLifecycleLease,
    writeAttempt: client.writeLifecycleAttempt,
    writeResourceIntent: client.writeLifecycleResourceIntent,
    writeResourceObservation: client.writeLifecycleResourceObservation,
    next: nextLifecycleAction,
    async openOrReuse(
      input: {
        projectId: string
        taskKey: string
        mode: string
        session: string
        machine: string
        ttlSeconds: number
      },
      destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
      reuse: (
        changes: readonly LifecycleChangeRecord[],
        recordedBranches: ReadonlyMap<LifecycleChangeRecord['id'], string | null>,
      ) => LifecycleChangeRecord | null,
    ): Promise<LifecycleChangeRecord> {
      const changes = await readAll((after) =>
        client.listLifecycleChanges(
          { projectId: input.projectId, taskKey: input.taskKey, after },
          destination,
        ),
      )
      const openChanges = changes.filter((candidate) => candidate.outcome === null)
      const resources = await Promise.all(
        openChanges.map((candidate) =>
          readAll((after) =>
            client.listLifecycleResources({ changeId: candidate.id, after }, destination),
          ),
        ),
      )
      const recordedBranches = new Map<LifecycleChangeRecord['id'], string | null>(
        openChanges.map((candidate, index) => [
          candidate.id,
          resources[index]!.find((resource: LifecycleResourceRecord) => resource.kind === 'tree')
            ?.branch ?? null,
        ]),
      )
      const change =
        reuse(changes, recordedBranches) ??
        (await client.openLifecycleChange(
          { projectId: input.projectId, taskKey: input.taskKey, mode: input.mode },
          destination,
        ))
      const lease = await client.takeLifecycleLease(
        change.id,
        {
          session: input.session,
          machine: input.machine,
          ttlSeconds: input.ttlSeconds,
        },
        destination,
      )
      return {
        ...change,
        ownerSession: input.session,
        ownerMachine: input.machine,
        epoch: lease.epoch,
        leaseUntil: lease.leaseUntil,
      }
    },
    async show(
      input: { projectId: string; taskKey: string; attempt: number | null },
      destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
    ): Promise<LifecycleShowResult> {
      const changes = await readAll((after) =>
        client.listLifecycleChanges(
          { projectId: input.projectId, taskKey: input.taskKey, after },
          destination,
        ),
      )
      const change = input.attempt
        ? changes.find((item) => item.attempt === input.attempt)
        : changes.reduce<LifecycleChangeRecord | undefined>(
            (latest, item) => (!latest || item.attempt > latest.attempt ? item : latest),
            undefined,
          )
      if (!change) return null
      const attempts = await readAll((after) =>
        client.listLifecycleAttempts({ changeId: change.id, after }, destination),
      )
      const resources = await readAll((after) =>
        client.listLifecycleResources({ changeId: change.id, after }, destination),
      )
      return { change, attempts: latestAttemptByStage(attempts), resources }
    },
  }
}

export type LifecycleService = ReturnType<typeof lifecycleService>
