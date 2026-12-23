// concern: context-item-store
/** Selects the authoritative context-item reader while retaining local-only persistence. */
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ContextHolderKind,
  type ContextItemHolderGroup,
  contextItemHolderGroup,
  type StoredContextItem,
} from '../../../shared/context-item-vocabulary.ts'
import { db } from '../database/db.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import {
  currentRecordWriteDecision,
  throwIfRecordRefused,
} from '../record/record-write-authority.ts'
import type { RecordWriteDecision } from '../record/record-write-decision.ts'
import {
  contextHolderCatalogueOwners,
  hostedContextItemDestination,
} from './context-item-hosted-client.ts'
import {
  getLocalContextItem,
  listLocalContextHolders,
  listLocalContextItems,
  removeLocalContextHolder,
  removeLocalContextItem,
  setLocalContextItem,
} from './context-item-store-sqlite.ts'

export type { StoredContextItem } from '../../../shared/context-item-vocabulary.ts'
export { removeLocalContextHolder, removeLocalContextItem, setLocalContextItem }

type ContextItemReadOwner = NonNullable<Parameters<typeof hostedContextItemDestination>[1]>
export type ContextItemHolderEntry = string | { holder: string; owner: ContextItemReadOwner }

type ContextItemReadSource = 'local' | 'hosted'

/** A catalogued item; `spaceId` names the hosted space it was read from and is absent locally. */
export type CataloguedContextItem = StoredContextItem & { spaceId?: string }
type CataloguedHolderGroup = Omit<ContextItemHolderGroup, 'items'> & {
  items: CataloguedContextItem[]
}

/** Pure install-mode decision for the context-item read boundary. */
export function contextItemReadSource(decision: RecordWriteDecision): ContextItemReadSource {
  throwIfRecordRefused(decision)
  return decision.verdict === 'hosted' ? 'hosted' : 'local'
}

export function contextItemReadSourceFor(database: Database = db()): ContextItemReadSource {
  return contextItemReadSource(currentRecordWriteDecision(database))
}

export function contextItemReadFailure(error: unknown): never {
  const detail = error instanceof Error ? error.message : String(error)
  throw new Error(
    `hosted context items could not be read (${detail})\n` +
      `remedy: run \`${PLATFORM_SLUG} record doctor\`, update a server missing the context-item read routes, then retry`,
  )
}

export async function listContextItems(
  holder: ContextItemHolderEntry | readonly ContextItemHolderEntry[],
  database: Database = db(),
): Promise<StoredContextItem[]> {
  const entries = Array.isArray(holder) ? [...holder] : [holder as ContextItemHolderEntry]
  if (entries.length === 0) return []
  const holders = entries.map((entry) => (typeof entry === 'string' ? entry : entry.holder))
  if (contextItemReadSourceFor(database) === 'local')
    return holders.flatMap((value) => listLocalContextItems(value, database))
  try {
    const client = recordApiClient()
    const groups = new Map<string, { destinationSpaceId: string; holders: string[] }>()
    for (const entry of entries) {
      const value = typeof entry === 'string' ? entry : entry.holder
      const destination = await hostedContextItemDestination(
        value,
        typeof entry === 'string' ? undefined : entry.owner,
      )
      const group = groups.get(destination.destinationSpaceId)
      if (group) group.holders.push(value)
      else groups.set(destination.destinationSpaceId, { ...destination, holders: [value] })
    }
    const items = (
      await Promise.all(
        [...groups.values()].map(({ holders: groupedHolders, ...destination }) =>
          client.listContextItems(groupedHolders, destination),
        ),
      )
    ).flat()
    const holderOrder = new Map(holders.map((value, index) => [value, index]))
    return items.sort(
      (left, right) =>
        (holderOrder.get(left.holder) ?? holders.length) -
        (holderOrder.get(right.holder) ?? holders.length),
    )
  } catch (error) {
    return contextItemReadFailure(error)
  }
}

export async function getContextItem(
  holder: string,
  slug: string,
  database: Database = db(),
  owner?: ContextItemReadOwner,
): Promise<StoredContextItem | null> {
  if (contextItemReadSourceFor(database) === 'local')
    return getLocalContextItem(holder, slug, database)
  try {
    const destination = await hostedContextItemDestination(holder, owner)
    return await recordApiClient().getContextItem(holder, slug, destination)
  } catch (error) {
    return contextItemReadFailure(error)
  }
}

async function inSpace<Result>(label: string, read: () => Promise<Result>): Promise<Result> {
  try {
    return await read()
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function listHostedContextHolders(
  holderKind: ContextHolderKind,
  database: Database,
): Promise<CataloguedHolderGroup[]> {
  const client = recordApiClient()
  const spaces = new Map<string, string>()
  for (const { label, owner } of contextHolderCatalogueOwners(holderKind, database)) {
    const { destinationSpaceId } = await inSpace(label, () =>
      hostedContextItemDestination('session:context-holder-catalogue', owner),
    )
    if (!spaces.has(destinationSpaceId)) spaces.set(destinationSpaceId, label)
  }
  const items = (
    await Promise.all(
      [...spaces].map(async ([spaceId, label]) => {
        const groups = await inSpace(label, () =>
          client.listContextHolders(holderKind, { destinationSpaceId: spaceId }),
        )
        return groups.flatMap((group) => group.items.map((item) => ({ ...item, spaceId })))
      }),
    )
  ).flat()
  return [...Map.groupBy(items, (item) => item.holder)]
    .map(([holder, held]) => contextItemHolderGroup(holder, held))
    .sort((left, right) => left.holderId.localeCompare(right.holderId))
}

/** Lists every holder of one kind on this machine. A space that cannot be read fails the listing. */
export async function listContextHolders(
  holderKind: ContextHolderKind,
  database: Database = db(),
): Promise<CataloguedHolderGroup[]> {
  if (contextItemReadSourceFor(database) === 'local')
    return listLocalContextHolders(holderKind, database)
  try {
    return await listHostedContextHolders(holderKind, database)
  } catch (error) {
    return contextItemReadFailure(error)
  }
}
