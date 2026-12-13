// concern: board-relay-policy
/** Selects interrupt-class messages and batches one socket notice without knowing stores or sockets. */

import type { BoardPurpose } from '../../../shared/board-purpose.ts'
import { BOARD_CONTEXT_LINE } from './board-policy.ts'
import type { BoardRelayDeliveryStatus } from './board-relay-delivery.ts'

export type BoardRelayDeliveryAction = 'stamp' | 'fall-back'

const DELIVERY_ACTIONS: Record<BoardRelayDeliveryStatus, BoardRelayDeliveryAction> = {
  delivered: 'stamp',
  held: 'fall-back',
  denied: 'fall-back',
  expired: 'fall-back',
  'no-status': 'stamp',
  'socket-error': 'fall-back',
}

export function boardRelayDeliveryAction(
  status: BoardRelayDeliveryStatus,
): BoardRelayDeliveryAction {
  return DELIVERY_ACTIONS[status]
}

export type BoardRelayMessage = {
  id: string
  kind: string
  purpose: BoardPurpose | null
  authorSession: string | null
  ackRequired: boolean
  acceptedReplyId: string | null
  rootAuthorSession: string | null
  text: string
}

export type BoardRelayReader = { session: string; project: string }

export function boardRelayInterrupt(message: BoardRelayMessage, reader: BoardRelayReader): boolean {
  if (message.authorSession === reader.session || message.purpose === 'standing') return false
  if (message.kind === 'reply') return message.rootAuthorSession === reader.session
  const requestOrQuestion = message.purpose === 'request' || message.kind === 'question'
  return requestOrQuestion && (message.ackRequired || message.acceptedReplyId !== null)
}

export type BoardRelayBurst = { messageIds: string[]; notice: string }

export function boardRelayBurst(
  messages: readonly BoardRelayMessage[],
  reader: BoardRelayReader,
  seen: ReadonlySet<string>,
): BoardRelayBurst | null {
  const selected = messages.filter(
    (message) => !seen.has(message.id) && boardRelayInterrupt(message, reader),
  )
  if (selected.length === 0) return null
  return {
    messageIds: selected.map((message) => message.id),
    notice: [
      'BOARD RELAY — interrupt-class messages',
      BOARD_CONTEXT_LINE,
      ...selected.map((message) => message.text),
    ].join('\n\n'),
  }
}
