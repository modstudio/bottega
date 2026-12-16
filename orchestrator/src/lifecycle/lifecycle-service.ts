// concern: lifecycle-service
/** The single lifecycle entry point; adapters call the hosted record client through this port. */

import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { LifecycleAttemptRecord, LifecycleChangeRecord } from '../record/record-lifecycle.ts'
import { latestAttemptByStage, nextLifecycleAction } from './lifecycle-next.ts'

export type LifecycleShowResult = {
  change: LifecycleChangeRecord
  attempts: ReadonlyMap<LifecycleAttemptRecord['stage'], LifecycleAttemptRecord>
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

export function lifecycleService(client: RecordLifecycleClient) {
  return {
    open: client.openLifecycleChange,
    list: client.listLifecycleChanges,
    get: client.getLifecycleChange,
    attempts: client.listLifecycleAttempts,
    takeLease: client.takeLifecycleLease,
    renewLease: client.renewLifecycleLease,
    releaseLease: client.releaseLifecycleLease,
    writeAttempt: client.writeLifecycleAttempt,
    next: nextLifecycleAction,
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
      return { change, attempts: latestAttemptByStage(attempts) }
    },
  }
}
