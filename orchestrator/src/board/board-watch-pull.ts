// concern: board-watch-pull
/** Adapts hosted cache refreshes to watcher pull outcomes. Must not know streams or timers. */

import { cachedHostedBoardMessages, refreshHostedBoard } from './board-hosted-cache.ts'

export type BoardWatchPullResult =
  | { kind: 'ok'; applied: number; newestCreatedAt: number | null }
  | { kind: 'incomplete'; applied: number; newestCreatedAt: number | null }
  | { kind: 'failed'; reason: string }

type MessageCreatedAt = { id: string; createdAt: string }

export function newestNewMessageCreatedAt(
  beforeIds: ReadonlySet<string>,
  afterMessages: readonly MessageCreatedAt[],
): number | null {
  let newest: number | null = null
  for (const message of afterMessages) {
    if (beforeIds.has(message.id)) continue
    const createdAt = Date.parse(message.createdAt)
    if (Number.isNaN(createdAt)) continue
    newest = Math.max(newest ?? Number.NEGATIVE_INFINITY, createdAt)
  }
  return newest
}

export async function pullHostedBoardForWatch(budgetMs: number): Promise<BoardWatchPullResult> {
  try {
    const beforeIds = new Set(cachedHostedBoardMessages().map((message) => message.id))
    const result = await refreshHostedBoard({ budgetMs })
    if (result.status === 'failed') return { kind: 'failed', reason: result.reason ?? 'failed' }
    const newestCreatedAt =
      result.applied === 0
        ? null
        : newestNewMessageCreatedAt(beforeIds, cachedHostedBoardMessages())
    if (result.status === 'incomplete')
      return { kind: 'incomplete', applied: result.applied, newestCreatedAt }
    return { kind: 'ok', applied: result.applied, newestCreatedAt }
  } catch (error) {
    return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}
