// concern: board-overview
/** Builds the operator's side-effect-free overview from local and hosted-cache roots. */

import { db } from '../database/db.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import {
  type BoardCommandSpace,
  hostedBoardSpaceFilter,
  localBoardSpaceFilter,
} from './board-command-space.ts'
import {
  BOARD_READ_REFRESH_BUDGET_MS,
  cachedHostedBoardMessages,
  hostedBoardVerificationWarning,
  refreshHostedBoard,
} from './board-hosted-cache.ts'
import { hostedMessageIsLive } from './board-hosted-cache-readers.ts'
import {
  HOSTED_BOARD_PRODUCT_STOPPED_REMEDY,
  hostedBoardStoppedMessage,
} from './board-hosted-refresh-message.ts'
import { type BoardStatusResult, boardStatus, hostedBoardStatusResult } from './board-operations.ts'
import { type BoardOrigin, messageRows, rowIsLive } from './board-store.ts'
import { type BoardThreadState, boardThreadState } from './board-thread-policy.ts'

type BoardKind = 'notice' | 'question'

export type BoardOverviewFilters = {
  kind?: BoardKind
  open?: boolean
  includeEnded?: boolean
}

type BoardOverviewBase = {
  recordId: string
  number: number | null
  kind: BoardKind
  purpose?: import('../../../shared/board-purpose.ts').BoardPurpose
  title: string | null
  audience: string | null
  audienceDescription?: string
  origin: BoardOrigin
  senderTags: { kind: 'task' | 'path' | 'topic'; value: string }[]
  createdAt: string
  expiresAt: string | null
  withdrawnAt: string | null
  ackRequired: boolean
  ackDeadline: string | null
  state: BoardThreadState
  reached: number | null
  acknowledged: number | null
  unacknowledged: string[] | null
  store: 'local' | 'hosted'
}

export type BoardOverviewEntry =
  | (BoardOverviewBase & { kind: 'notice' })
  | (BoardOverviewBase & {
      kind: 'question'
      replyCount: number
      acceptedReplyId: string | null
    })

export type GatheredBoardOverviewRow = { message: BoardOverviewEntry; ended: boolean }

export function boardOverview(
  rows: GatheredBoardOverviewRow[],
  filters: BoardOverviewFilters = {},
): BoardOverviewEntry[] {
  return rows
    .filter((row) => !filters.kind || row.message.kind === filters.kind)
    .filter(
      (row) =>
        !filters.open || (row.message.kind === 'question' && row.message.acceptedReplyId === null),
    )
    .filter((row) => filters.includeEnded || !row.ended)
    .map((row) => row.message)
    .toSorted(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.recordId.localeCompare(left.recordId),
    )
}

function statusEntry(
  status: BoardStatusResult,
  replyCount: number,
  store: 'local' | 'hosted',
): BoardOverviewEntry | null {
  const message = status.message
  if (message.kind !== 'notice' && message.kind !== 'question') return null
  const required = {
    title: message.title,
    origin: message.origin,
    senderTags: message.senderTags,
    createdAt: message.createdAt,
    ackRequired: message.ackRequired,
    state: message.state,
  }
  for (const [field, value] of Object.entries(required)) {
    if (value === null) throw new Error(`board message ${message.recordId} is missing ${field}`)
  }
  const base: BoardOverviewBase = {
    recordId: message.recordId,
    number: message.number,
    kind: message.kind,
    purpose: message.purpose ?? 'information',
    title: message.title as string,
    audience: message.audience,
    audienceDescription: message.audienceDescription,
    origin: message.origin as BoardOrigin,
    senderTags: message.senderTags as BoardOverviewBase['senderTags'],
    createdAt: message.createdAt as string,
    expiresAt: message.expiresAt,
    withdrawnAt: message.withdrawnAt,
    ackRequired: message.ackRequired as boolean,
    ackDeadline: message.ackDeadline,
    state: message.state as BoardThreadState,
    reached: status.reached,
    acknowledged: status.acknowledged,
    unacknowledged: status.unacknowledged,
    store,
  }
  return message.kind === 'question'
    ? {
        ...base,
        kind: 'question',
        replyCount,
        acceptedReplyId: message.acceptedReplyId,
      }
    : { ...base, kind: 'notice' }
}

async function localEntries(
  clock: number,
  rows = messageRows(),
): Promise<GatheredBoardOverviewRow[]> {
  const roots = rows.filter(
    (row) =>
      row.thread_root_record_id === null && (row.kind === 'notice' || row.kind === 'question'),
  )
  const replyCounts = new Map<string, number>()
  for (const row of rows) {
    if (row.kind !== 'reply' || row.thread_root_record_id === null) continue
    replyCounts.set(
      row.thread_root_record_id,
      (replyCounts.get(row.thread_root_record_id) ?? 0) + 1,
    )
  }
  const entries = await Promise.all(
    roots.map(async (row) => ({
      message: statusEntry(
        await boardStatus(String(row.number), { env: {}, clock }),
        replyCounts.get(row.record_id) ?? 0,
        'local',
      ),
      ended: !rowIsLive(row, clock),
    })),
  )
  return entries.filter((row) => row.message !== null) as GatheredBoardOverviewRow[]
}

function hostedEntries(messages: HostedBoardMessage[], clock: number): GatheredBoardOverviewRow[] {
  const replies = new Map<string, number>()
  for (const message of messages) {
    if (message.kind !== 'reply' || message.threadRootId === null) continue
    replies.set(message.threadRootId, (replies.get(message.threadRootId) ?? 0) + 1)
  }
  return messages
    .filter((message) => message.threadRootId === null)
    .map((message) => {
      const current = {
        ...message,
        state: boardThreadState({
          acceptedReplyId: message.acceptedReplyId,
          withdrawnAt: message.withdrawnAt,
          expiresAt: message.expiresAt,
          clock,
        }),
      }
      return {
        message: statusEntry(
          hostedBoardStatusResult(current),
          replies.get(message.id) ?? 0,
          'hosted',
        ),
        ended: !hostedMessageIsLive(message, clock),
      }
    })
    .filter((row) => row.message !== null) as GatheredBoardOverviewRow[]
}

export async function listBoardOverview(
  filters: BoardOverviewFilters = {},
  input: {
    env?: Record<string, string | undefined>
    clock?: number
    budgetMs?: number
    client?: RecordApiClient
    refresh?: typeof refreshHostedBoard
    space?: BoardCommandSpace
  } = {},
): Promise<{ messages: BoardOverviewEntry[]; warning: string | null }> {
  const clock = input.clock ?? Date.now()
  const refreshed = await (input.refresh ?? refreshHostedBoard)({
    budgetMs: input.budgetMs ?? BOARD_READ_REFRESH_BUDGET_MS,
    env: input.env,
    client: input.client,
  })
  if (refreshed.status !== 'local' && refreshed.status !== 'success')
    throw new Error(
      hostedBoardStoppedMessage('overview', refreshed, HOSTED_BOARD_PRODUCT_STOPPED_REMEDY),
    )
  if (refreshed.status === 'local') {
    const rows = messageRows()
    const messages = boardOverview(await localEntries(clock, rows), filters)
    const scope = input.space && localBoardSpaceFilter(rows, input.space)
    const selected = scope ? messages.filter(({ recordId }) => scope.includes(recordId)) : messages
    scope?.report()
    return { messages: selected, warning: null }
  }
  const rows = cachedHostedBoardMessages(db())
  const messages = boardOverview(hostedEntries(rows, clock), filters)
  const scope = input.space && hostedBoardSpaceFilter(rows, input.space)
  const selected = scope ? messages.filter(({ recordId }) => scope.includes(recordId)) : messages
  scope?.report()
  return { messages: selected, warning: hostedBoardVerificationWarning() }
}
