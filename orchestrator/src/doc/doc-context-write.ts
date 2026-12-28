// concern: doc-context-write
/** Pure write policy for one structured context item. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'

import {
  CONTEXT_ITEM_KINDS,
  type ContextItemKind,
  HANDOFF_ITEM_ID,
  handoffSetCommand,
  splitContextHolder,
} from '../../../shared/context-item-vocabulary.ts'
import {
  type answerRecordShape,
  type ContextRecordName,
  RECORD_SHAPES,
  recordShapeRefusal,
} from '../../../shared/record-shape.ts'
import type { HubTaskReference } from '../workflow/workflow-task-reference.ts'

export type ContextTaskIdentity = Pick<
  HubTaskReference,
  'key' | 'record_id' | 'project' | 'parent_key'
>

export const CONTEXT_ITEM_MAX_CHARS = {
  ruling: RECORD_SHAPES.ruling.maxChars,
  position: RECORD_SHAPES['self-ruling'].maxChars,
  fact: 800,
  pointer: 400,
  handoff: 4000,
} as const satisfies Record<ContextItemKind, number>

const CONTEXT_ITEM_RECORD_NAMES = {
  ruling: 'ruling',
  position: 'self-ruling',
} as const satisfies Partial<Record<ContextItemKind, ContextRecordName>>

type InvertedRecordNames<Mapping extends Record<string, ContextRecordName>> = {
  [RecordName in Mapping[keyof Mapping]]: {
    [Kind in keyof Mapping]: Mapping[Kind] extends RecordName ? Kind : never
  }[keyof Mapping]
}

function invertAnswerContextKinds<
  const Mapping extends Record<string, ReturnType<typeof answerRecordShape>>,
>(
  mapping: Mapping &
    (Exclude<ReturnType<typeof answerRecordShape>, Mapping[keyof Mapping]> extends never
      ? unknown
      : never),
): InvertedRecordNames<Mapping> {
  return Object.fromEntries(
    Object.entries(mapping).map(([kind, record]) => [record, kind]),
  ) as InvertedRecordNames<Mapping>
}

/** The context kind written for each answer shape, derived from the store's shape policy. */
export const ANSWER_CONTEXT_KINDS = invertAnswerContextKinds(CONTEXT_ITEM_RECORD_NAMES)

/** A ruling names where the user gave it: a question, a board message, or the chat on a date. */
const RULING_SOURCE = /^(q\d+|board:[0-9a-f-]{36}|chat \d{4}-\d{2}-\d{2})$/

export type ContextProfile = 'epic' | 'task' | 'session'
export type ContextItem = {
  holder: string
  id: string
  kind: ContextItemKind
  source: string
  body: string
  questionNumber?: number | null
  target?: string | null
}
export type ContextWriteFacts = {
  profile: ContextProfile
  siblings: ContextItem[]
  related: ContextItem[]
  pointerRefusal: string | null
  claimedTask: string | null
}
/** A policy refusal is distinct from a storage failure that can be retried unchanged. */
export class ContextWriteRefusalError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContextWriteRefusalError'
  }
}

const PROFILE = {
  epic: CONTEXT_ITEM_KINDS,
  task: CONTEXT_ITEM_KINDS,
  session: CONTEXT_ITEM_KINDS,
} as const satisfies Record<ContextProfile, readonly ContextItemKind[]>

function normalizeContextBody(body: string): string {
  return body.toLowerCase().replace(/\s+/g, ' ').trim()
}

export function contextWriteRefusal(item: ContextItem, facts: ContextWriteFacts): string | null {
  const address = `context item ${item.id}`
  if (!(PROFILE[facts.profile] as readonly ContextItemKind[]).includes(item.kind)) {
    return `${address} refused: ${facts.profile} profile does not allow kind ${item.kind}`
  }
  const shape = contextItemShapeRefusal(item)
  if (shape) return shape
  if (facts.profile === 'session' && facts.claimedTask && item.kind === 'ruling') {
    return `${address} refused: task-level ${item.kind} written to a session; write it with ${PLATFORM_SLUG} agent context set --task ${facts.claimedTask}`
  }
  if (item.kind === 'pointer' && facts.pointerRefusal) {
    return `${address} refused: ${facts.pointerRefusal}`
  }
  const normalized = normalizeContextBody(item.body)
  for (const other of facts.related) {
    const related = normalizeContextBody(other.body)
    if (normalized === related || (normalized.length >= 80 && related.includes(normalized))) {
      return `${address} refused: restates ${other.holder}/${other.id}; point at that item instead`
    }
  }
  return null
}

/** The rules one item obeys without facts about its holder, so the hosted record applies them too. */
export function contextItemShapeRefusal(item: ContextItem): string | null {
  const metadata = contextItemMetadataRefusal(item)
  if (metadata) return metadata
  const record = CONTEXT_ITEM_RECORD_NAMES[item.kind as keyof typeof CONTEXT_ITEM_RECORD_NAMES]
  if (record !== undefined) {
    const refusal = recordShapeRefusal(record, item.body)
    return refusal === null ? null : `context item ${item.id} refused: ${refusal}`
  }
  return contextItemLengthRefusal(item)
}

function contextItemMetadataRefusal(item: ContextItem): string | null {
  const address = `context item ${item.id}`
  if (!item.source.trim()) return `${address} refused: every item requires a non-empty source`
  if (item.kind === 'ruling' && !RULING_SOURCE.test(item.source.trim())) {
    return `${address} refused: a ruling source names where it was given; write --source as q<number>, board:<id> or chat <YYYY-MM-DD>`
  }
  if (item.kind === 'ruling' && !item.body.trim()) {
    return `${address} refused: a ruling requires a non-empty body`
  }
  if (item.questionNumber !== undefined) {
    const question = /^q(\d+)$/.exec(item.source.trim())
    const expectedQuestionNumber =
      ['ruling', 'position'].includes(item.kind) && question ? Number(question[1]) : null
    if (item.questionNumber !== expectedQuestionNumber) {
      return `${address} refused: question number does not match kind and source`
    }
  }
  const handoffRefusal = contextItemHandoffRefusal(item)
  if (handoffRefusal) return `${address} refused: ${handoffRefusal}`
  const targetRefusal = contextItemTargetRefusal(item)
  if (targetRefusal) return `${address} refused: ${targetRefusal}`
  return null
}

/** The handoff kind and the id `handoff` are written only as each other, on a task. */
function contextItemHandoffRefusal(item: ContextItem): string | null {
  const reservedId = item.id === HANDOFF_ITEM_ID
  if (item.kind !== 'handoff')
    return reservedId
      ? `the id ${HANDOFF_ITEM_ID} is the handoff's; give this ${item.kind} another id, or write the handoff with ${handoffSetCommand('<KEY>')}`
      : null
  if (reservedId && item.holder.startsWith('task:')) return null
  return `a handoff is written only on a task, with the id ${HANDOFF_ITEM_ID}; write it with ${handoffSetCommand('<KEY>')}`
}

function contextItemTargetRefusal(item: ContextItem): string | null {
  if (item.target === undefined) return null
  if (item.kind !== 'pointer') {
    return item.target == null ? null : 'target is only valid for a pointer'
  }
  const pointer = item.body.trim()
  if (!item.target) return 'a pointer requires its resolved target'
  // A ref or an all-digit abbreviation that is not a pull request resolves to its commit.
  const commit = /^[0-9a-f]{40}$/i.test(item.target)
  const pr = /^#?(\d+)$/.exec(pointer)
  if (pr) {
    return item.target === pr[1] || (commit && item.target.startsWith(pr[1]!))
      ? null
      : 'target does not match the pointer body'
  }
  if (/^[0-9a-f]{4,39}$/i.test(pointer)) {
    return commit && item.target.toLowerCase().startsWith(pointer.toLowerCase())
      ? null
      : 'target does not match the resolved commit'
  }
  return item.target === pointer || commit ? null : 'target does not match the pointer body'
}

function contextItemLengthRefusal(item: ContextItem): string | null {
  if (item.body.length > CONTEXT_ITEM_MAX_CHARS[item.kind]) {
    const address = `context item ${item.id}`
    return `${address} refused: ${item.kind} limit is ${CONTEXT_ITEM_MAX_CHARS[item.kind]} characters`
  }
  return null
}

/** Only the session owning a session or cursor holder may write or drop its items. */
export function holderOwnershipRefusal(
  holder: string,
  caller: string | null,
  id: string,
  cursorOwner?: string | null,
): string | null {
  if (holder.startsWith('session:')) {
    const owner = holder.slice('session:'.length)
    return owner === caller
      ? null
      : `context item ${id} refused: only owning session ${owner} may write ${holder}`
  }
  const address = splitContextHolder(holder)
  if (address.holderKind !== 'cursor') return null
  return cursorOwner && cursorOwner === caller
    ? null
    : `context item ${id} refused: cursor ${address.holderId} belongs to another session; write from its owning session, or on the task`
}
