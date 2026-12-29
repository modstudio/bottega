// concern: board-push-policy
/**
 * Decides whether a board message belongs in a reader's pushed delivery.
 * Hosted successor authority is public.board_reply_elect_successor; these predicates serve local delivery.
 */

import type { BoardPurpose } from '../../../shared/board-purpose.ts'
import { boardHeaderValue, type PresenceFact, resolveAudience } from './board-policy.ts'

export type BoardPushDecision = 'withheld' | 'ordinary' | 'acknowledgement'
export type BoardReaderStart = string | null | 'unbounded'
export type DeferredReplySuccessor = { replyRecordId: string; threadTitle: string }

export const DEFERRED_REPLY_SUCCESSOR_NAMED_LIMIT = 3
export const WITHDRAWAL_SUPERSESSION_GRACE_MS = 3 * 60 * 1_000
const WITHDRAWAL_DELIVERY_PREFIX = 'withdrawn:'

export const withdrawalDeliveryId = (id: string): string => `${WITHDRAWAL_DELIVERY_PREFIX}${id}`

export const parseWithdrawalDeliveryId = (id: string): string | null =>
  id.startsWith(WITHDRAWAL_DELIVERY_PREFIX) ? id.slice(WITHDRAWAL_DELIVERY_PREFIX.length) : null

export const isWithdrawalDeliveryId = (id: string): boolean =>
  parseWithdrawalDeliveryId(id) !== null

const titlePrefix = (title: string): string => title.split(':', 1)[0]!.trim()

export const withdrawalSupersessionPrefix = (title: string): string | null =>
  title.includes(':') ? titlePrefix(title) : null

export function withdrawalSuperseded(
  withdrawn: { authorSession: string | null; title: string; createdAt: string },
  laterRoots: Array<{ authorSession: string | null; title: string; createdAt: string }>,
): boolean {
  const prefix = withdrawalSupersessionPrefix(withdrawn.title)
  return (
    prefix !== null &&
    laterRoots.some(
      (root) =>
        root.authorSession === withdrawn.authorSession &&
        titlePrefix(root.title) === prefix &&
        Date.parse(root.createdAt) > Date.parse(withdrawn.createdAt),
    )
  )
}

export function withdrawalDeliveryText(input: {
  id: string
  title: string
  withdrawnAt: string
}): string {
  return `WITHDRAWN: "${boardHeaderValue(input.title)}" (${boardHeaderValue(input.id)}) was withdrawn by its author at ${boardHeaderValue(input.withdrawnAt)}; anything you paused for it may resume.`
}

export function withdrawalPending(input: {
  isRoot: boolean
  withdrawnReason: string | null
  withdrawnAt: string | null
  deliveredAt: string | null
  authorSession: string | null
  readerSession: string
  alreadyDelivered: boolean
  now: number
}): boolean {
  return (
    input.isRoot &&
    input.withdrawnReason === 'author' &&
    input.withdrawnAt !== null &&
    input.deliveredAt !== null &&
    input.authorSession !== input.readerSession &&
    !input.alreadyDelivered &&
    Date.parse(input.deliveredAt) < Date.parse(input.withdrawnAt) &&
    input.now - Date.parse(input.withdrawnAt) >= WITHDRAWAL_SUPERSESSION_GRACE_MS
  )
}

export function reportReplySuccessorDecision(input: {
  rootAuthorLive: boolean
  rootAuthorReceivedReply: boolean
  readerIsArchitect: boolean
  readerProject: string
  rootProject: string | null
  readerIsParticipant: boolean
  successorClaimed: boolean
  readerBeganAt: string | null
  authorLastActivityAt: number | null
  replyPostedAt: string
}): boolean {
  return (
    !input.rootAuthorLive &&
    !input.rootAuthorReceivedReply &&
    !input.readerIsParticipant &&
    !input.successorClaimed &&
    input.readerIsArchitect &&
    input.rootProject !== null &&
    input.readerProject === input.rootProject &&
    input.readerBeganAt !== null &&
    input.authorLastActivityAt !== null &&
    Date.parse(input.replyPostedAt) > input.authorLastActivityAt &&
    Date.parse(input.readerBeganAt) > input.authorLastActivityAt
  )
}

export function replySuccessorAddressing(input: {
  presence: PresenceFact[]
  reader: string
  rootAuthorSession: string
  rootAuthorReceivedReply: boolean
  rootProject: string | null
  readerIsParticipant: boolean
  successorClaimed: boolean
  readerBeganAt: string | null
  replyPostedAt: string
  now: number
  liveWindowMs: number
}): boolean {
  const readerFact = input.presence.find(
    (row) => row.reader === input.reader && !row.taskAudienceOnly,
  )
  const authorFact = input.presence.find(
    (row) => row.reader === input.rootAuthorSession && !row.taskAudienceOnly,
  )
  return reportReplySuccessorDecision({
    rootAuthorLive: resolveAudience(
      { kind: 'session', value: input.rootAuthorSession },
      input.presence,
      input.now,
      input.liveWindowMs,
    ).includes(input.rootAuthorSession),
    rootAuthorReceivedReply: input.rootAuthorReceivedReply,
    readerIsArchitect: readerFact?.role === 'architect',
    readerProject: readerFact?.project ?? '',
    rootProject: input.rootProject,
    readerIsParticipant: input.readerIsParticipant,
    successorClaimed: input.successorClaimed,
    readerBeganAt: input.readerBeganAt,
    authorLastActivityAt: authorFact?.lastSeen ?? null,
    replyPostedAt: input.replyPostedAt,
  })
}

function acknowledgementPushDecision(input: {
  acknowledgementDeadline: string | null
  readerBeganAt: BoardReaderStart
  postedAt: string
  clock: number
}): BoardPushDecision {
  if (
    input.acknowledgementDeadline !== null &&
    Date.parse(input.acknowledgementDeadline) <= input.clock
  )
    return 'withheld'
  if (input.readerBeganAt === null) return 'withheld'
  if (input.readerBeganAt !== 'unbounded' && input.readerBeganAt > input.postedAt) return 'withheld'
  return 'acknowledgement'
}

function olderThanReader(
  readerBeganAt: BoardReaderStart,
  postedAt: string,
  purpose?: BoardPurpose,
): boolean {
  return (
    readerBeganAt !== null &&
    readerBeganAt !== 'unbounded' &&
    purpose !== 'standing' &&
    postedAt < readerBeganAt
  )
}

export function boardPushDecision(input: {
  acknowledgementRequired: boolean
  postedAt: string
  acknowledgementDeadline: string | null
  expiresAt: string | null
  purpose?: BoardPurpose
  readerBeganAt: BoardReaderStart
  clock: number
  reportReplySuccessor?: boolean
}): BoardPushDecision {
  if (input.expiresAt !== null && Date.parse(input.expiresAt) <= input.clock) return 'withheld'
  if (input.acknowledgementRequired)
    return acknowledgementPushDecision({
      acknowledgementDeadline: input.acknowledgementDeadline,
      readerBeganAt: input.readerBeganAt,
      postedAt: input.postedAt,
      clock: input.clock,
    })
  if (olderThanReader(input.readerBeganAt, input.postedAt, input.purpose))
    return input.reportReplySuccessor ? 'ordinary' : 'withheld'
  return 'ordinary'
}

/** Only a held successor is deferred and named; a candidate-only reply is dropped. */
export type ReplySuccessorNoticeState =
  | { reportReplySuccessor: true; successorHeld: boolean }
  | { reportReplySuccessor?: false; successorHeld?: never }

export function selectPushNotices<
  T extends {
    ackRequired: boolean
    ackDeadline: string | null
    createdAt: string
    expiresAt: string | null
    purpose?: BoardPurpose
    threadTitle?: string
  } & ReplySuccessorNoticeState,
>(
  readerBeganAt: BoardReaderStart,
  candidates: T[],
  clock: number,
  claimReplySuccessors = true,
  include?: (notice: T, eligible: boolean) => boolean,
): {
  notices: T[]
  withheldOlderCount: number
  deferredReplySuccessorCount: number
  deferredReplySuccessors: T[]
} {
  const deferredReplySuccessors: T[] = []
  let withheldOlderCount = 0
  const notices = candidates.flatMap((notice) => {
    const decision = boardPushDecision({
      acknowledgementRequired: notice.ackRequired,
      postedAt: notice.createdAt,
      acknowledgementDeadline: notice.ackDeadline,
      expiresAt: notice.expiresAt,
      readerBeganAt,
      purpose: notice.purpose,
      clock,
      reportReplySuccessor: notice.reportReplySuccessor,
    })
    const eligible =
      decision !== 'withheld' && (!notice.reportReplySuccessor || claimReplySuccessors)
    if (include && !include(notice, eligible)) return []
    if (decision === 'withheld') {
      withheldOlderCount += 1
      return []
    }
    if (notice.reportReplySuccessor && !claimReplySuccessors) {
      if (notice.successorHeld) deferredReplySuccessors.push(notice)
      return []
    }
    return [notice]
  })
  return {
    notices,
    withheldOlderCount,
    deferredReplySuccessorCount: deferredReplySuccessors.length,
    deferredReplySuccessors,
  }
}

export function deferredReplySuccessorWarning(
  replies: DeferredReplySuccessor[],
  deliveryCommand: string,
): string | null {
  if (!replies.length) return null
  const named = replies
    .slice(0, DEFERRED_REPLY_SUCCESSOR_NAMED_LIMIT)
    .map(
      (reply) =>
        `"${boardHeaderValue(reply.threadTitle)}" (reply ${boardHeaderValue(reply.replyRecordId)})`,
    )
    .join(', ')
  const remaining = replies.length - DEFERRED_REPLY_SUCCESSOR_NAMED_LIMIT
  const more = remaining > 0 ? `, and ${remaining} more` : ''
  return `Deferred report replies: ${named}${more}. Each is held, not lost. The next board delivery that can claim it delivers it. Run ${boardHeaderValue(deliveryCommand)} to deliver it now.`
}

export const missingReaderStartWarning = (reader: string): string =>
  `Board reader ${reader} has no recorded start; no messages were withheld by age.`
