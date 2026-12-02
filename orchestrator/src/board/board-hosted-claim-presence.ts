// concern: hosted-board-claim-presence
/** Fetches the live hosted claims needed to address task-audience messages. */

import type { Database } from 'bun:sqlite'
import type { RecordApiClient } from '../record/record-api-client.ts'
import { listAllBoardClaims } from '../record/record-api-client-board-claims.ts'
import {
  BOARD_CLAIMS_PAGE_LIMIT,
  type HostedBoardClaim,
  type HostedBoardMessage,
} from '../record/record-board-contract.ts'
import { withinHostedBoardRefreshBudget } from './board-hosted-refresh-budget.ts'
import { parseAudience } from './board-policy.ts'

type ClaimScope = { project: string; projectId: string; taskKeys: Set<string> }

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
  client: RecordApiClient
  deadline: number
  now?: () => number
}): Promise<HostedBoardClaim[]> {
  const now = input.now ?? Date.now
  const scopes = hostedTaskClaimScopes(input.messages, input.database)
  if (scopes.length === 0) return []
  const pages = await Promise.all(
    scopes.map((scope) =>
      withinHostedBoardRefreshBudget(
        (signal) =>
          listAllBoardClaims(input.client, scope.project, scope.projectId, {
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
