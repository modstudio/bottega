// concern: hosted-board-claim-presence
/** Fetches the live hosted claims needed to address task-audience messages. */

import type { Database } from 'bun:sqlite'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { listAllBoardClaims } from '../record/record-api-client-board-claims.ts'
import {
  BOARD_CLAIMS_PAGE_LIMIT,
  type HostedBoardClaim,
  type HostedBoardMessage,
} from '../record/record-board-contract.ts'
import { claimIsLive, taskClaimPresenceFacts } from './board-claim-policy.ts'
import { withinHostedBoardRefreshBudget } from './board-hosted-refresh-budget.ts'
import { type PresenceFact, parseAudience } from './board-policy.ts'

type ClaimScope = { project: string; projectId: string; taskKeys: Set<string> }
export type HostedTaskClaimScope = { projectId: string; taskKey: string }

export function hostedPresenceFacts(
  claims: HostedBoardClaim[],
  at: number,
  base: PresenceFact[],
  machine: string,
): PresenceFact[] {
  const liveTaskClaims = claims.flatMap((claim) =>
    claim.subject.kind === 'task' &&
    claimIsLive({
      closed: claim.closedAt !== null,
      lapsesAt: Date.parse(claim.lapsesAt),
      runStatus: null,
      now: at,
      boundToOpenCursor: false,
    })
      ? [{ reader: claim.holderSession, taskKey: claim.subject.value }]
      : [],
  )
  return [...base, ...taskClaimPresenceFacts(liveTaskClaims, machine)]
}

export function hostedTaskClaimScopes(messages: HostedBoardMessage[]): HostedTaskClaimScope[] {
  const scopes = new Map<string, HostedTaskClaimScope>()
  for (const message of messages) {
    if (!message.audience) continue
    const audience = parseAudience(message.audience)
    if (audience.kind !== 'task') continue
    const projectId = message.scopeProjectIds[0]
    if (!projectId) continue
    const scope = { projectId, taskKey: audience.value }
    scopes.set(`${projectId}\u0000${audience.value}`, scope)
  }
  return [...scopes.values()]
}

function resolvedClaimScopes(messages: HostedBoardMessage[], database: Database): ClaimScope[] {
  const pairs = hostedTaskClaimScopes(messages)
  const projectNames = new Map<string, string>()
  for (const message of messages) {
    const projectId = message.scopeProjectIds[0]
    if (projectId && message.origin.project && !projectNames.has(projectId))
      projectNames.set(projectId, message.origin.project)
  }
  const scopes = new Map<string, ClaimScope>()
  for (const pair of pairs) {
    const stored = database
      .query('SELECT name FROM project WHERE record_id=?')
      .get(pair.projectId) as {
      name: string
    } | null
    const project = stored?.name ?? projectNames.get(pair.projectId)
    if (!project) continue
    const scope = scopes.get(pair.projectId) ?? {
      project,
      projectId: pair.projectId,
      taskKeys: new Set<string>(),
    }
    scope.taskKeys.add(pair.taskKey)
    scopes.set(pair.projectId, scope)
  }
  return [...scopes.values()]
}

export async function prefetchHostedTaskClaims(input: {
  messages: HostedBoardMessage[]
  database: Database
  client?: RecordApiClient
  deadline: number
  now?: () => number
}): Promise<HostedBoardClaim[]> {
  const now = input.now ?? Date.now
  const scopes = resolvedClaimScopes(input.messages, input.database)
  if (scopes.length === 0) return []
  const client = input.client ?? recordApiClient()
  const pages = await Promise.all(
    scopes.map((scope) =>
      withinHostedBoardRefreshBudget(
        (signal) =>
          listAllBoardClaims(client, scope.project, scope.projectId, {
            openOnly: true,
            subjectKind: 'task',
            subjectValues: [...scope.taskKeys],
            limit: BOARD_CLAIMS_PAGE_LIMIT,
            signal,
          }),
        input.deadline - now(),
      ),
    ),
  )
  return pages.flat()
}
