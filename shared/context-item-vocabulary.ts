// concern: context-item-vocabulary
/** Context-item values shared by local policy, hosted validation, and storage schemas. */
import { PLATFORM_SLUG } from './brand.ts'

export const CONTEXT_ITEM_KINDS = ['ruling', 'position', 'fact', 'pointer', 'handoff'] as const
export type ContextItemKind = (typeof CONTEXT_ITEM_KINDS)[number]

/** No automatic cleanup or whole-holder clear removes a ruling; only a deletion by id does. */
export const survivesBulkRemoval = (item: { kind: ContextItemKind }): boolean =>
  item.kind === 'ruling'

/** How each item kind is named wherever a task's stored items are shown. */
export const CONTEXT_ITEM_LABELS: Record<ContextItemKind, string> = {
  ruling: 'You',
  position: 'Agent',
  fact: 'Fact',
  pointer: 'Pointer',
  handoff: 'Handoff',
}

/** A task's lasting decisions and what is only true while it is worked on, each newest first. */
export function splitContextItems<T extends { kind: ContextItemKind; updatedAt: string }>(
  items: readonly T[],
): { decisions: T[]; working: T[] } {
  const newest = [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return {
    decisions: newest.filter(survivesBulkRemoval),
    working: newest.filter((item) => !survivesBulkRemoval(item)),
  }
}

export const WORKING_STATE_NOTE = 'Temporary. Cleared when the task closes.'

/** A task has at most one handoff, because a handoff item is only written at this id. */
export const HANDOFF_ITEM_ID = 'handoff'

/** The command that writes or replaces one task's handoff, as refusals name it. */
export const handoffSetCommand = (taskKey: string): string =>
  `${PLATFORM_SLUG} agent context set --task ${taskKey} --id ${HANDOFF_ITEM_ID} --kind handoff --source <source> "<text>"`

export const CONTEXT_HOLDER_KINDS = ['task', 'session', 'cursor'] as const
export type ContextHolderKind = (typeof CONTEXT_HOLDER_KINDS)[number]

/** The context-item read payload shared by local and hosted persistence. */
export type StoredContextItem = {
  recordId: string
  holder: string
  id: string
  kind: ContextItemKind
  body: string
  source: string
  questionNumber: number | null
  target: string | null
  revision: string
  createdAt: string
  updatedAt: string
}

/** One holder and its items as returned by context-holder catalogue reads. */
export type ContextItemHolderGroup = {
  holder: string
  holderId: string
  updatedAt: string
  items: StoredContextItem[]
}

/** Builds the single holder-group representation used by both persistence modes. */
export function contextItemHolderGroup(
  holder: string,
  items: StoredContextItem[],
): ContextItemHolderGroup {
  const { holderId } = splitContextHolder(holder)
  return {
    holder,
    holderId,
    updatedAt: items.reduce(
      (latest, item) => (item.updatedAt > latest ? item.updatedAt : latest),
      items[0]!.updatedAt,
    ),
    items,
  }
}

/** Splits a `<kind>:<id>` holder address, refusing an unknown kind or an empty id. */
export function splitContextHolder(holder: string): {
  holderKind: ContextHolderKind
  holderId: string
} {
  const separator = holder.indexOf(':')
  const holderKind = holder.slice(0, separator)
  const holderId = holder.slice(separator + 1)
  if (!(CONTEXT_HOLDER_KINDS as readonly string[]).includes(holderKind) || !holderId) {
    throw new Error(`invalid context holder ${JSON.stringify(holder)}`)
  }
  return { holderKind: holderKind as ContextHolderKind, holderId }
}
