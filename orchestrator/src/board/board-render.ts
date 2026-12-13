import type { BoardPurpose } from '../../../shared/board-purpose.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  BOARD_BODY_MAX_CHARS,
  BOARD_TITLE_MAX_CHARS,
  boardHeaderValue,
  HEADER_BREAK,
} from './board-policy.ts'
import type { BoardTag } from './board-tags.ts'

export const quoteBoardBody = (value: string): string =>
  `> ${value.slice(0, BOARD_BODY_MAX_CHARS).replace(HEADER_BREAK, '\n> ')}`

export function formatBoardSender(sender: string): string {
  if (!sender.startsWith('architect ')) return boardHeaderValue(sender)
  const match = /^architect ([\s\S]+?) \([\s\S]*?, ([\s\S]+?)\)(, from run ([\s\S]+))?$/.exec(
    sender,
  )
  if (!match) return boardHeaderValue(sender)
  const session = match[1]!.slice(0, 8)
  const project = match[2]!
  const run = match[4] ? `, from run ${match[4]}` : ''
  return boardHeaderValue(`architect ${session} (${project})${run}`)
}

export type PendingAcknowledgement = {
  id: string
  author: string
  title: string
  body: string
  deadline: string
  deliveredAt: string | null
  purpose: BoardPurpose
}

export const BOARD_DELIVERY_MAX_CHARS = 2_000
export const BOARD_DELIVERY_MAX_MESSAGES = 5

export type BoardDelivery = {
  id: string
  text: string
  requiresAcknowledgement: boolean
  createdAt: string
  deliveredAt: string | null
  purpose?: BoardPurpose
}

export type BoardDeliveryMoment = 'session-start' | 'running'

export const boardPendingCommand = (session: string): string =>
  `${PLATFORM_SLUG} board pending --session ${session}`

export function boardDeliveryForm(
  purpose: BoardPurpose | undefined,
  moment: BoardDeliveryMoment,
): 'one-line' | 'full' {
  if (purpose === 'request') return 'full'
  if (purpose === 'standing' && moment === 'running') return 'full'
  return 'one-line'
}

const BOARD_DELIVERY_TRUNCATED = `\n\n[Message cut to fit; ${PLATFORM_SLUG} board read shows it whole.]`

function truncateBoardDelivery(message: BoardDelivery, maxChars: number): BoardDelivery {
  if (message.text.length <= maxChars) return message
  const keep = Math.max(0, maxChars - BOARD_DELIVERY_TRUNCATED.length)
  return {
    ...message,
    text: message.text.slice(0, keep).trimEnd() + BOARD_DELIVERY_TRUNCATED,
  }
}

function boardDeliveryOverflow(remaining: number): string | null {
  if (!remaining) return null
  const state = remaining === 1 ? 'message remains' : 'messages remain'
  return `${remaining} more board ${state}; ${PLATFORM_SLUG} board read shows them.`
}

function selectedDeliveryChars(selected: BoardDelivery[]): number {
  if (!selected.length) return 0
  return selected.map((item) => item.text).join('\n\n').length + 2
}

const boardDeliveryOverflowChars = (overflow: string | null): number =>
  overflow === null ? 0 : overflow.length + 2

export function boundedBoardDelivery(messages: BoardDelivery[]): {
  messages: BoardDelivery[]
  overflow: string | null
} {
  const ordered = [...messages].sort(
    (left, right) =>
      Number(right.requiresAcknowledgement) - Number(left.requiresAcknowledgement) ||
      Date.parse(left.createdAt) - Date.parse(right.createdAt),
  )
  const selected: BoardDelivery[] = []
  for (const message of ordered) {
    if (selected.length === BOARD_DELIVERY_MAX_MESSAGES) break
    const remaining = ordered.length - selected.length - 1
    const overflow = boardDeliveryOverflow(remaining)
    const available =
      BOARD_DELIVERY_MAX_CHARS -
      selectedDeliveryChars(selected) -
      boardDeliveryOverflowChars(overflow)
    if (available <= 0) break
    if (message.text.length > available && selected.length > 0) break
    const bounded = truncateBoardDelivery(message, available)
    if (bounded.text.length > available) break
    selected.push(bounded)
    if (bounded.text !== message.text) break
  }
  const remaining = ordered.length - selected.length
  return {
    messages: selected,
    overflow: boardDeliveryOverflow(remaining),
  }
}

export function renderPendingAcknowledgement(notice: PendingAcknowledgement): string {
  return [
    `BOARD NOTICE ${boardHeaderValue(notice.id)} from ${formatBoardSender(notice.author)}`,
    `Title: ${boardHeaderValue(notice.title.slice(0, BOARD_TITLE_MAX_CHARS))}`,
    `Acknowledgement: required; run ${PLATFORM_SLUG} board ack ${boardHeaderValue(notice.id)}`,
    quoteBoardBody(notice.body),
  ].join('\n')
}

function boardHoldInstruction(message: { id: number | string; purpose?: BoardPurpose }): string[] {
  if (message.purpose !== 'request') return []
  return [
    `If you pause work for this notice, run ${PLATFORM_SLUG} session hold --on ${boardHeaderValue(message.id)} so your heartbeat wakes you when it changes.`,
  ]
}

function renderCompactNotice(message: {
  id: number | string
  kind?: string
  purpose?: BoardPurpose
  sender: string
  title: string
  body: string
  ackRequired: boolean
  tags: string[]
}): string {
  return [
    `BOARD ${message.kind === 'suggestion' ? 'SUGGESTION' : 'NOTICE'} ${boardHeaderValue(message.id)} from ${formatBoardSender(message.sender)}`,
    `Title: ${boardHeaderValue(message.title.slice(0, BOARD_TITLE_MAX_CHARS))}`,
    ...(message.kind === 'suggestion'
      ? [
          `Acknowledgement: ${boardHeaderValue(`dispose with ${PLATFORM_SLUG} board suggestion post ${message.id} --audience <expr> or ${PLATFORM_SLUG} board suggestion decline ${message.id}`)}`,
        ]
      : message.ackRequired
        ? [
            `Acknowledgement: required; run ${PLATFORM_SLUG} board ack ${boardHeaderValue(message.id)}`,
          ]
        : []),
    ...(message.tags.length ? [`Tags: ${boardHeaderValue(message.tags.join(', '))}`] : []),
    quoteBoardBody(message.body),
    ...boardHoldInstruction(message),
  ].join('\n')
}

export function renderBoardNotice(message: {
  id: number | string
  kind?: string
  purpose?: BoardPurpose
  authorKind: string
  authorSession: string | null
  authorHarness: string | null
  authorProject: string | null
  authorRunId?: string | string | null
  title: string
  audience?: string
  body: string
  expiresAt: string
  ackRequired: boolean
  tags: BoardTag[]
  worker?: boolean
}): string {
  const sender =
    message.authorKind === 'operator'
      ? 'operator'
      : message.authorKind === 'worker'
        ? `worker run ${message.authorRunId ?? 'unknown'}`
        : `architect ${message.authorSession ?? 'unknown'} (${message.authorHarness ?? 'unknown harness'}, ${message.authorProject ?? 'unknown project'})${message.authorRunId ? `, from run ${message.authorRunId}` : ''}`
  return renderCompactNotice({
    id: message.id,
    kind: message.kind,
    purpose: message.purpose,
    sender,
    title: message.title,
    body: message.body,
    ackRequired: message.ackRequired,
    tags: message.tags.map((tag) => `${tag.kind}:${tag.value}`),
  })
}

export function renderBoardNoticeOneLine(message: {
  id: number | string
  title: string
  sender: string
  ackRequired: boolean
  body: string
  kind?: string
  purpose?: BoardPurpose
  tags?: string[]
}): string {
  return renderCompactNotice({ ...message, tags: message.tags ?? [] })
}
