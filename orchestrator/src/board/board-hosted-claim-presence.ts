// concern: hosted-board-claim-presence
/** Fetches the live hosted claims needed to address task-audience messages. */

import type { Database } from 'bun:sqlite'
import { hostname } from 'node:os'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { listAllBoardClaims } from '../record/record-api-client-board-claims.ts'
import {
  BOARD_CLAIMS_PAGE_LIMIT,
  type HostedBoardClaim,
  type HostedBoardMessage,
} from '../record/record-board-contract.ts'
import { withinHostedBoardRefreshBudget } from './board-hosted-refresh-budget.ts'
import { OPERATOR_READER, parseAudience } from './board-policy.ts'
import { basePresenceFacts } from './board-store.ts'

type ClaimScope = { project: string; projectId: string; taskKeys: Set<string> }

export function hostedPresenceFacts(claims: HostedBoardClaim[], database: Database, at: number) {
  const readers = new Map<string, { role: 'operator' | 'architect'; taskKeys: Set<string> }>()
  for (const claim of claims) {
    if (
      claim.closedAt !== null ||
      Date.parse(claim.lapsesAt) <= at ||
      claim.subject.kind !== 'task'
    )
      continue
    const reader = claim.holderSession ?? OPERATOR_READER
    const fact = readers.get(reader) ?? {
      role: claim.holderSession === null ? ('operator' as const) : ('architect' as const),
      taskKeys: new Set<string>(),
    }
    fact.taskKeys.add(claim.subject.value)
    readers.set(reader, fact)
  }
  return [
    ...basePresenceFacts(database),
    ...[...readers].map(([reader, fact]) => ({
      reader,
      readerRunRecordId: null,
      role: fact.role,
      project: '',
      machine: hostname(),
      live: true,
      taskKeys: fact.taskKeys,
      taskAudienceOnly: true,
    })),
  ]
}

export function hostedTaskClaimScopes(
  messages: HostedBoardMessage[],
  database: Database,
): ClaimScope[] {
  const scopes = new Map<string, ClaimScope>()
  for (const message of messages) {
    if (!message.audience?.startsWith('task:')) continue
    const audience = parseAudience(message.audience)
    if (audience.kind !== 'task') continue
    const projectId = message.scopeProjectIds[0]
    if (!projectId) continue
    const stored = database.query('SELECT name FROM project WHERE record_id=?').get(projectId) as {
      name: string
    } | null
    const project = stored?.name ?? message.origin.project
    if (!project) continue
    const scope = scopes.get(projectId) ?? { project, projectId, taskKeys: new Set<string>() }
    scope.taskKeys.add(audience.value)
    scopes.set(projectId, scope)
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
  const scopes = hostedTaskClaimScopes(input.messages, input.database)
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
