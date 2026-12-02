// concern: record-api-client-board-claims
/** Builds hosted board-claim requests. */

import {
  type BoardClaimListOptions,
  boardClaimListPath,
  type RecordClientRequest,
  type RecordWriteDestination,
} from './record-api-client-paths.ts'
import type { HostedBoardClaim, HostedBoardTakeClaimInput } from './record-board-contract.ts'

export type RecordBoardClaimClient = {
  takeBoardClaim(
    input: HostedBoardTakeClaimInput,
    destination: RecordWriteDestination,
  ): Promise<HostedBoardClaim & { action: 'taken' | 'renewed' | 'taken-over' }>
  renewBoardClaim(
    id: string,
    destination: RecordWriteDestination,
    input?: { holderSession?: string | null },
  ): Promise<HostedBoardClaim>
  releaseBoardClaim(
    id: string,
    destination: RecordWriteDestination,
    input?: { holderSession?: string | null },
  ): Promise<HostedBoardClaim>
  listBoardClaims(
    project: string,
    projectId?: string | null,
    options?: BoardClaimListOptions,
  ): Promise<{ claims: HostedBoardClaim[]; nextCursor: string | null }>
  listAllBoardClaims(
    project: string,
    projectId?: string | null,
    options?: Omit<BoardClaimListOptions, 'after'>,
  ): Promise<HostedBoardClaim[]>
  releaseBoardTaskClaims(
    input: { project: string; projectId?: string | null; key: string },
    destination: RecordWriteDestination,
  ): Promise<{ released: number }>
  releaseBoardSessionClaims(
    input: { holderSession: string },
    destination: RecordWriteDestination,
  ): Promise<{ released: number }>
}

export function recordBoardClaimClient(request: RecordClientRequest): RecordBoardClaimClient {
  const client: RecordBoardClaimClient = {
    takeBoardClaim: (input, destination) =>
      request('/v1/board/claims', {
        method: 'PUT',
        body: JSON.stringify(input),
        ...destination,
      }),
    renewBoardClaim: (id, destination, input) =>
      request(`/v1/board/claims/${id}/renew`, {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
        ...destination,
      }),
    releaseBoardClaim: (id, destination, input) =>
      request(`/v1/board/claims/${id}/release`, {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
        ...destination,
      }),
    listBoardClaims: (project, projectId, options) =>
      request(boardClaimListPath(project, projectId, options), { signal: options?.signal }),
    listAllBoardClaims: (project, projectId, options) =>
      listAllBoardClaims(client, project, projectId, options),
    releaseBoardTaskClaims: (input, destination) =>
      request('/v1/board/claims/release-task', {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination,
      }),
    releaseBoardSessionClaims: (input, destination) =>
      request('/v1/board/claims/release-session', {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination,
      }),
  }
  return client
}

/** Reads every server-bounded page for one already-scoped claim query. */
export async function listAllBoardClaims(
  client: Pick<RecordBoardClaimClient, 'listBoardClaims'>,
  project: string,
  projectId: string | null | undefined,
  options: Omit<BoardClaimListOptions, 'after'> = {},
): Promise<HostedBoardClaim[]> {
  const claims: HostedBoardClaim[] = []
  let after: string | undefined
  do {
    const page = await client.listBoardClaims(project, projectId, { ...options, after })
    claims.push(...page.claims)
    after = page.nextCursor ?? undefined
  } while (after)
  return claims
}
