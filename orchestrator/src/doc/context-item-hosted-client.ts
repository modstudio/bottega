// concern: context-item-hosted-client
/** Binds hosted context-item writes to the holder's record destination. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ContextHolderKind,
  splitContextHolder,
} from '../../../shared/context-item-vocabulary.ts'
import type { RecordWriteOwner } from '../../../shared/record-write-space.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { projectAt, projects } from '../project/projects.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { recordWriteDestination } from '../record/record-write-destination.ts'
import { contextCursorOwner, resolveContextTaskByRecordId } from './context-write-adapter.ts'

export async function contextItemOwner(holder: string): Promise<RecordWriteOwner | null> {
  const address = splitContextHolder(holder)
  if (address.holderKind === 'session') {
    return { kind: 'session', checkoutProject: projectAt(process.cwd())?.name ?? null }
  }
  if (address.holderKind === 'task') {
    const { task, failure } = await resolveContextTaskByRecordId(address.holderId)
    if (task) return { kind: 'task', projectName: task.project }
    throw new RecordApiRequestError(
      failure
        ? `task context owner could not be resolved because the task record could not be read (${failure}); run \`${PLATFORM_SLUG} record doctor\`, then retry`
        : `task context owner could not be resolved; retry with \`${PLATFORM_SLUG} agent context set --task <KEY>\``,
      'refused',
      409,
    )
  }
  if (address.holderKind === 'cursor') {
    const cursor = await contextCursorOwner(holder)
    if (cursor) return { kind: 'project', name: cursor.project }
    throw new RecordApiRequestError(
      `cursor context owner could not be resolved; write from the cursor's owning session, or on the task`,
      'refused',
      409,
    )
  }
  return null
}

/**
 * Every record space that can hold this kind: that of each registered project declaring one, plus
 * the personal space for sessions, which write there from a checkout of no project. Never derived
 * from the cwd. A project declaring no space cannot have hosted context.
 */
export function contextHolderCatalogueOwners(
  holderKind: ContextHolderKind,
  database: Database,
): Array<{ label: string; owner: RecordWriteOwner }> {
  const owners: Array<{ label: string; owner: RecordWriteOwner }> = projects({}, database)
    .filter(({ settings }) => declaredRecordSpace(settings) !== null)
    .map(({ name }) => ({ label: `project ${name}`, owner: { kind: 'project', name } }))
  if (holderKind === 'session')
    owners.push({ label: 'the personal space', owner: { kind: 'personal' } })
  return owners
}

export async function hostedContextItemClient(holder: string, suppliedOwner?: RecordWriteOwner) {
  const client = recordApiClient()
  const owner = suppliedOwner ?? (await contextItemOwner(holder))
  const destination = await recordWriteDestination(client, owner)
  return {
    upsert: (input: Parameters<typeof client.upsertContextItem>[0]) =>
      client.upsertContextItem(input, destination),
    remove: (id: string, input: { expectedRevision?: string }) =>
      client.deleteContextItem(id, input, destination),
  }
}

const destinationByClient = new WeakMap<
  object,
  Map<string, Promise<{ destinationSpaceId: string }>>
>()

function ownerCacheKey(owner: RecordWriteOwner | null): string {
  return JSON.stringify(owner)
}

/** Resolves a context holder to the same hosted space used by its writes. */
export async function hostedContextItemDestination(
  holder: string,
  suppliedOwner?: RecordWriteOwner,
) {
  const client = recordApiClient()
  const owner = suppliedOwner ?? (await contextItemOwner(holder))
  let destinations = destinationByClient.get(client)
  if (!destinations) {
    destinations = new Map()
    destinationByClient.set(client, destinations)
  }
  const key = ownerCacheKey(owner)
  const cached = destinations.get(key)
  if (cached) return cached
  const destination = recordWriteDestination(client, owner)
  destinations.set(key, destination)
  return destination
}
