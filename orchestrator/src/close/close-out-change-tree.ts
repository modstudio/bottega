// concern: change-tree close-out adapter
/** Converts a pending change-tree reconcile into the legacy close-out report shape. */

import { db } from '../database/db.ts'
import type { CloseOutResult } from './close-out-report.ts'

export type ReleaseChangeTree = (input: { path: string; holderId: string }) => Promise<{
  matched: boolean
  result?: { reports: { kind: string; reason?: string }[] }
}>

export async function releaseChangeTreeBeforeCloseOut(input: {
  runId: string
  dryRun: boolean
  release?: ReleaseChangeTree
}): Promise<CloseOutResult | null> {
  if (input.dryRun || !input.release) return null
  const recorded = db()
    .query<{ worktree: string | null }, [string]>('SELECT worktree FROM run WHERE record_id=?')
    .get(input.runId)
  if (!recorded?.worktree) return null
  const changeTree = await input.release({ path: recorded.worktree, holderId: input.runId })
  if (!changeTree.matched) return null
  const report = changeTree.result?.reports[0]
  if (!report || report.kind === 'released') return null
  return {
    runId: input.runId,
    worktree: recorded.worktree,
    outcome: 'held',
    reportOutcome: 'kept',
    detail: report.reason ?? `change tree reconciliation is pending (${report.kind})`,
  }
}
