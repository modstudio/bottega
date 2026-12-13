import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { BOARD_TITLE_MAX_CHARS, boardHeaderValue } from './board-policy.ts'
import { formatBoardSender, quoteBoardBody } from './board-render.ts'

export function renderBoardQuestion(message: {
  id: number | string
  origin: string
  title: string
  audience?: string
  body: string
  expiresAt: string
  tags: string[]
}): string {
  return [
    `BOARD QUESTION ${boardHeaderValue(message.id)} from ${formatBoardSender(message.origin)}`,
    `Title: ${boardHeaderValue(message.title.slice(0, BOARD_TITLE_MAX_CHARS))}`,
    ...(message.tags.length ? [`Tags: ${boardHeaderValue(message.tags.join(', '))}`] : []),
    `Response: ${boardHeaderValue(`reply with ${PLATFORM_SLUG} board reply ${message.id} --body <text>`)}`,
    quoteBoardBody(message.body),
  ].join('\n')
}

export function renderBoardReply(message: {
  id: number | string
  origin: string
  rootId: number | string
  rootTitle: string
  audience?: string
  body: string
}): string {
  return [
    `BOARD REPLY ${boardHeaderValue(message.id)} from ${formatBoardSender(message.origin)}`,
    `Thread: ${boardHeaderValue(message.rootTitle.slice(0, BOARD_TITLE_MAX_CHARS))} (${boardHeaderValue(message.rootId)})`,
    quoteBoardBody(message.body),
  ].join('\n')
}

export function renderBoardReplyDelivery(message: {
  id: number | string
  origin: string
  rootId: number | string
  rootTitle: string
  body: string
}): string {
  return renderBoardReply({
    id: message.id,
    origin: message.origin,
    rootId: message.rootId,
    rootTitle: message.rootTitle,
    body: message.body,
  })
}
