// concern: record-api-client
/** Builds hosted board root-message requests. */

import type {
  RecordClientRequest,
  RecordRequestDestination,
  RecordWriteDestination,
} from './record-api-client-paths.ts'
import { recordPathSegment } from './record-api-client-paths.ts'
import type {
  HostedBoardAcceptInput,
  HostedBoardChanges,
  HostedBoardFilingCompleteInput,
  HostedBoardFilingFailInput,
  HostedBoardMessage,
  HostedBoardOverview,
  HostedBoardOverviewFilters,
  HostedBoardPostInput,
  HostedBoardPresenceInput,
  HostedBoardReachPage,
  HostedBoardReceipt,
  HostedBoardReceiptInput,
  HostedBoardReplyInput,
  HostedBoardSessionInput,
  HostedBoardStatus,
  HostedBoardSuccessorInput,
  HostedBoardSuccessorResult,
  HostedBoardThread,
  HostedBoardWriteClientResponse,
} from './record-board-contract.ts'
import { hostedBoardReplyBody } from './record-board-contract.ts'

type BoardRootClient = {
  listBoardReach(query: {
    since: string
    after?: string
    signal?: AbortSignal
  }): Promise<HostedBoardReachPage>
  listBoardChanges(
    query: {
      after?: string
      limit?: number
      machineId?: string | null
      presence?: HostedBoardPresenceInput[]
      signal?: AbortSignal
    },
    destination?: RecordRequestDestination,
  ): Promise<HostedBoardChanges>
  listBoardMessages(
    query?: HostedBoardOverviewFilters,
    signal?: AbortSignal,
  ): Promise<HostedBoardOverview>
  postBoardMessage(
    input: HostedBoardPostInput,
    destination: RecordWriteDestination,
    signal?: AbortSignal,
  ): Promise<HostedBoardWriteClientResponse>
  withdrawBoardMessage(
    id: string,
    destination: RecordWriteDestination,
    input?: HostedBoardSessionInput,
    signal?: AbortSignal,
  ): Promise<HostedBoardMessage>
}

function recordBoardRootClient(request: RecordClientRequest): BoardRootClient {
  return {
    listBoardReach: (query) => {
      const search = new URLSearchParams({ since: query.since })
      if (query.after) search.set('after', query.after)
      return request<HostedBoardReachPage>(`/v1/board/reach?${search}`, { signal: query.signal })
    },
    listBoardChanges: (query, destination) => {
      const search = new URLSearchParams()
      if (query.after) search.set('after', query.after)
      if (query.limit) search.set('limit', String(query.limit))
      if (query.machineId) search.set('machineId', query.machineId)
      if (query.presence?.length) search.set('presence', JSON.stringify(query.presence))
      const suffix = search.toString()
      return request(`/v1/board/changes${suffix ? `?${suffix}` : ''}`, {
        signal: query.signal,
        ...destination,
      })
    },
    listBoardMessages: (query = {}, signal) => {
      const search = new URLSearchParams()
      if (query.kind) search.set('kind', query.kind)
      if (query.open !== undefined) search.set('open', String(query.open))
      if (query.includeEnded !== undefined) search.set('includeEnded', String(query.includeEnded))
      if (query.ownTitlePrefix !== undefined) search.set('ownTitlePrefix', query.ownTitlePrefix)
      const suffix = search.toString()
      return request(`/v1/board/messages${suffix ? `?${suffix}` : ''}`, { signal })
    },
    postBoardMessage: (input, destination, signal) =>
      request('/v1/board/messages', {
        method: 'PUT',
        body: JSON.stringify(input),
        signal,
        ...destination,
      }),
    withdrawBoardMessage: (id, destination, input, signal) =>
      request(`/v1/board/messages/${recordPathSegment(id)}/withdraw`, {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
        signal,
        ...destination,
      }),
  }
}

function recordBoardMessageClient(request: RecordClientRequest) {
  return {
    replyBoardMessage: (
      rootId: string,
      input: HostedBoardReplyInput,
      destination: RecordWriteDestination,
    ) =>
      request<HostedBoardWriteClientResponse>(
        `/v1/board/messages/${recordPathSegment(rootId)}/replies`,
        {
          method: 'POST',
          body: hostedBoardReplyBody(input),
          ...destination,
        },
      ),
    acceptBoardAnswer: (
      id: string,
      input: HostedBoardAcceptInput,
      destination: RecordWriteDestination,
    ) =>
      request<HostedBoardThread>(`/v1/board/messages/${recordPathSegment(id)}/accept`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination,
      }),
    takeBoardFilingLease: (
      id: string,
      destination: RecordWriteDestination,
      input?: HostedBoardSessionInput,
    ) =>
      request<HostedBoardMessage>(`/v1/board/messages/${recordPathSegment(id)}/filing-lease`, {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
        ...destination,
      }),
    completeBoardFilingLease: (
      id: string,
      input: HostedBoardFilingCompleteInput,
      destination: RecordWriteDestination,
    ) =>
      request<HostedBoardMessage>(
        `/v1/board/messages/${recordPathSegment(id)}/filing-lease/complete`,
        {
          method: 'POST',
          body: JSON.stringify(input),
          ...destination,
        },
      ),
    failBoardFilingLease: (
      id: string,
      input: HostedBoardFilingFailInput,
      destination: RecordWriteDestination,
    ) =>
      request<HostedBoardMessage>(`/v1/board/messages/${recordPathSegment(id)}/filing-lease/fail`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination,
      }),
    getBoardThread: (id: string) =>
      request<HostedBoardThread>(`/v1/board/threads/${recordPathSegment(id)}`),
    getBoardStatus: (id: string) =>
      request<HostedBoardStatus>(`/v1/board/messages/${recordPathSegment(id)}/status`),
    putBoardReceipt: (
      input: HostedBoardReceiptInput,
      destination: RecordWriteDestination,
      signal?: AbortSignal,
    ) =>
      request<HostedBoardReceipt>('/v1/board/receipts', {
        method: 'PUT',
        body: JSON.stringify(input),
        signal,
        ...destination,
      }),
  }
}

function recordBoardCoordinationClient(request: RecordClientRequest) {
  return {
    takeBoardSuccessor: (input: HostedBoardSuccessorInput, destination: RecordWriteDestination) =>
      request<HostedBoardSuccessorResult>('/v1/board/successor', {
        method: 'PUT',
        body: JSON.stringify(input),
        ...destination,
      }),
  }
}

export function recordBoardClient(request: RecordClientRequest) {
  return {
    ...recordBoardRootClient(request),
    ...recordBoardMessageClient(request),
    ...recordBoardCoordinationClient(request),
  }
}
