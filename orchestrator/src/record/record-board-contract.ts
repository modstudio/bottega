// concern: record-board-contract
/** Hosted board JSON contract. Must not know SQL or local stores. */
import {
  BOARD_PURPOSES,
  type BoardPurpose,
  defaultBoardPurpose,
} from '../../../shared/board-purpose.ts'
import {
  type ReplyAudienceOption,
  replyAudienceValue,
} from '../../../shared/board-reply-audience-options.ts'
import type { HostedBoardWriteResponse } from '../../../shared/board-write-result.ts'

export { BOARD_PURPOSES, defaultBoardPurpose }

export const BOARD_CHANGES_PAGE_LIMIT = 100
export const BOARD_CLAIMS_PAGE_LIMIT = 100
export const BOARD_MESSAGES_PAGE_LIMIT = 100
export const BOARD_MESSAGE_REVISION_LOCK_KEY = 968_000_002

export type HostedBoardClaimCursor = { at: string; id: string }

export function encodeHostedBoardClaimCursor(cursor: HostedBoardClaimCursor): string {
  return btoa(JSON.stringify(cursor))
}

export function decodeHostedBoardClaimCursor(value: string): HostedBoardClaimCursor {
  const parsed: unknown = JSON.parse(atob(value))
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('at' in parsed) ||
    typeof parsed.at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(parsed.at) ||
    Number.isNaN(Date.parse(parsed.at)) ||
    !('id' in parsed) ||
    typeof parsed.id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(parsed.id)
  ) {
    throw new Error('board claim cursor is malformed')
  }
  return { at: parsed.at, id: parsed.id }
}

export class RecordBoardError extends Error {
  status: 400 | 403 | 404 | 409 | 413 | 429
  constructor(message: string, status: 400 | 403 | 404 | 409 | 413 | 429 = 400) {
    super(message)
    this.name = 'RecordBoardError'
    this.status = status
  }
}

export function asBoardError<T>(run: () => T, status: 400 | 403 | 404 | 409 | 413 | 429 = 400): T {
  try {
    return run()
  } catch (error) {
    if (error instanceof RecordBoardError) throw error
    throw new RecordBoardError(error instanceof Error ? error.message : String(error), status)
  }
}

type HostedBoardOrigin = {
  kind: string
  session: string | null
  harness: string | null
  project: string | null
  projectStored?: boolean
  runId: string | null
}

type HostedBoardSenderTag = { kind: 'task' | 'path' | 'topic'; value: string }

type HostedBoardTag = HostedBoardSenderTag & { origin: 'sender' | 'inferred' }

export type HostedBoardMessage = {
  id: string
  spaceId?: string
  kind: string
  purpose?: BoardPurpose | null
  threadRootId: string | null
  title: string | null
  body: string
  audience: string | null
  audienceDescription?: string
  origin: HostedBoardOrigin
  senderTags: HostedBoardSenderTag[]
  createdAt: string
  expiresAt: string | null
  withdrawnAt: string | null
  state: string | null
  acceptedReplyId: string | null
  acceptedBy: string | null
  acceptedAt: string | null
  noteId: string | null
  notePendingError: string | null
  revision: string
  scopeProjectIds: string[]
  recipientUserIds: string[]
  sharedSpaceReach?: boolean
  claimId: string | null
  authorUserId: string
  authorSession: string | null
  ackRequired: boolean
  ackDeadline: string | null
  hiddenAt?: string | null
  hiddenByUserId?: string | null
  hiddenReason?: string | null
}

export type HostedBoardWriteServerResponse = HostedBoardMessage &
  Required<Pick<HostedBoardWriteResponse, 'duplicateOf'>>
export type HostedBoardWriteClientResponse = HostedBoardMessage & HostedBoardWriteResponse

export type HostedBoardReply = {
  id: string
  body: string
  origin: HostedBoardOrigin
  createdAt: string
}

export type HostedBoardThread = {
  root: HostedBoardMessage
  replies: HostedBoardReply[]
}

export type HostedBoardReceipt = {
  messageId: string
  readerUserId: string
  readerSession: string
  readerRunRecordId?: string | null
  audienceAtPosting: boolean
  deliveredAt: string | null
  acknowledgedAt: string | null
  successor: boolean
}

export type HostedBoardPresenceInput = {
  session: string
  projectId: string
  role: 'architect'
  firstSeen: string
  lastSeen: string
}

export type HostedBoardSuccessorInput = {
  messageId: string
  candidateSession: string
}

export type HostedBoardSuccessorResult = { elected: boolean; holder: string | null }

export type HostedBoardChange = {
  message: HostedBoardMessage
  tags: HostedBoardTag[]
  receipts: HostedBoardReceipt[]
}

export type HostedBoardChanges = {
  userId: string
  items: HostedBoardChange[]
  highestRevision: string | null
}

export type HostedBoardStatus = {
  message: HostedBoardMessage
  receipts: HostedBoardReceipt[]
}

type HostedBoardOverviewBase = {
  id: string
  kind: 'notice' | 'question'
  purpose?: BoardPurpose
  title: string | null
  audience: string | null
  audienceDescription?: string
  origin: HostedBoardOrigin
  senderTags: HostedBoardSenderTag[]
  createdAt: string
  expiresAt: string | null
  withdrawnAt: string | null
  ackRequired: boolean
  ackDeadline: string | null
  state: 'open' | 'accepted' | 'withdrawn' | 'expired'
  reached: number | null
  acknowledged: number | null
  unacknowledged: string[] | null
  store: 'hosted'
}

export type HostedBoardOverviewEntry =
  | (HostedBoardOverviewBase & { kind: 'notice' })
  | (HostedBoardOverviewBase & {
      kind: 'question'
      replyCount: number
      acceptedReplyId: string | null
    })

export type HostedBoardOverviewFilters = {
  kind?: 'notice' | 'question'
  open?: boolean
  includeEnded?: boolean
  ownTitlePrefix?: string
}

export type HostedBoardOverview = {
  messages: HostedBoardOverviewEntry[]
  truncated: boolean
}

export type HostedBoardClaim = {
  id: string
  project: string
  subject: { kind: 'task' | 'path' | 'resource' | 'queued-task'; value: string }
  holder: string
  holderSession: string | null
  note: string | null
  runId: string | null
  takenAt: string
  renewedAt: string
  lapsesAt: string
  live: boolean
  closedAt: string | null
  closeReason: string | null
  previousClaimIds: string[]
  supersededByClaimId: string | null
}

export type HostedBoardCreateContent = {
  kind: string
  purpose?: BoardPurpose | null
  audience: string | null
  title: string | null
  body: string
  ackRequired: boolean
  ackDeadline: string | null
  expiresAt: string | null
  threadRootId: string | null
  scopeProjectIds: string[]
  recipientUserIds: string[]
  sharedSpaceReach: boolean
  claimId: string | null
  senderTags: HostedBoardSenderTag[]
  authorProjectId?: string | null
}

export type HostedBoardPostInput = {
  id: string
  kind: 'notice' | 'question'
  purpose?: BoardPurpose
  audience: string
  title: string
  body: string
  ackRequired?: boolean
  ackDeadline?: string | null
  expiresAt: string
  task?: string
  paths?: string[]
  topics?: string[]
  authorSession?: string | null
  authorHarness?: string | null
  authorMachineId?: string | null
  authorRunId?: string | null
  project?: string
  projectId?: string | null
  currentTaskKey?: string | null
}

export type HostedBoardReplyInput = {
  id: string
  body: string
  audience?: ReplyAudienceOption
  authorSession?: string | null
  authorHarness?: string | null
  authorMachineId?: string | null
  authorRunId?: string | null
  project?: string
  projectId?: string | null
}

export function hostedBoardReplyBody(input: HostedBoardReplyInput): string {
  return JSON.stringify({
    ...input,
    audience: input.audience && replyAudienceValue(input.audience),
  })
}

export type HostedBoardSessionInput = { authorSession?: string | null }

export type HostedBoardAcceptInput = HostedBoardSessionInput & { replyId: string }

export type HostedBoardFilingCompleteInput = HostedBoardSessionInput & { noteId: string }

export type HostedBoardFilingFailInput = HostedBoardSessionInput & { error: string }

export type HostedBoardReceiptInput = {
  messageId: string
  readerSession: string
  readerRunRecordId?: string | null
  audienceAtPosting: boolean
  delivered?: boolean
  acknowledged?: boolean
}

export type HostedBoardTakeClaimInput = {
  id: string
  project: string
  projectId: string
  subject: string
  durationMs?: number
  runId?: string | null
  note?: string
  holderSession?: string | null
}
