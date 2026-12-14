// concern: board-watch-pull
/** Adapts hosted cache refreshes to watcher pull outcomes. Must not know streams or timers. */

import { cachedHostedBoardMessages, refreshHostedBoard } from './board-hosted-cache.ts'

export type BoardWatchPullResult =
  | { kind: 'ok'; applied: number; newestCreatedAt: number | null }
  | { kind: 'incomplete'; applied: number; newestCreatedAt: number | null }
  | { kind: 'failed'; reason: string }

const cachedRevisions = () =>
  new Map(cachedHostedBoardMessages().map((message) => [message.id, message.revision]))

function newestAppliedCreatedAt(before: Map<string, string>): number | null {
  let newest: number | null = null
  for (const message of cachedHostedBoardMessages()) {
    const prior = before.get(message.id)
    if (prior !== undefined && BigInt(prior) >= BigInt(message.revision)) continue
    newest = Math.max(newest ?? Number.NEGATIVE_INFINITY, Date.parse(message.createdAt))
  }
  return newest
}

export async function pullHostedBoardForWatch(budgetMs: number): Promise<BoardWatchPullResult> {
  try {
    const before = cachedRevisions()
    const result = await refreshHostedBoard({ budgetMs })
    if (result.status === 'failed') return { kind: 'failed', reason: result.reason ?? 'failed' }
    const newestCreatedAt = result.applied === 0 ? null : newestAppliedCreatedAt(before)
    if (result.status === 'incomplete')
      return { kind: 'incomplete', applied: result.applied, newestCreatedAt }
    return { kind: 'ok', applied: result.applied, newestCreatedAt }
  } catch (error) {
    return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) }
  }
}
