// concern: claimed lifecycle tree release
/** Gathers who claims a lifecycle tree, applies the claimant decision and clears the extra claims. */

import { closeOutKeepTreeDecision, treeKeepNamers } from '../close/tree-keep.ts'
import { type CloseOutIntent, heldDecisionText } from '../close/tree-keep-decision.ts'
import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import { claimedTreeDecision } from '../lifecycle/run-tree-claimants.ts'
import { claimSettlement, settleClaims } from '../resources/resource-claims.ts'
import { runRootRecord } from '../run/run-root-record.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { isSyntheticLifecycleJob } from '../run/synthetic-lifecycle-job.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'

type Claimant = { record_id: string; job: string; worktree?: string }

export type ClaimedTreeRelease =
  | { kind: 'hold'; reason: string }
  | { kind: 'release'; ownerRunId: string; clearRunIds: string[] }

/** Decide a tree several runs record from their states, so retry order cannot change the answer. */
export function claimedTreeRelease(
  path: string,
  claimants: readonly Claimant[],
  cursorWorktrees: OpenCursorWorktree[],
  intent: CloseOutIntent,
): ClaimedTreeRelease {
  const statuses = db()
    .query(
      `SELECT record_id, status FROM run WHERE record_id IN (${claimants.map(() => '?').join(',')})`,
    )
    .all(...claimants.map((claimant) => claimant.record_id)) as {
    record_id: string
    status: string
  }[]
  const jobs = new Map(claimants.map((claimant) => [claimant.record_id, claimant.job]))
  const owner = claimants.find((claimant) => isSyntheticLifecycleJob(claimant.job))
  const naming = owner
    ? closeOutKeepTreeDecision(owner.record_id, path, intent, cursorWorktrees).naming
    : null
  const namers = treeKeepNamers(path, null, cursorWorktrees)
  const decision = claimedTreeDecision({
    claimants: statuses.map((row) => ({
      runId: row.record_id,
      state: TERMINAL_RUN_STATUS_SET.has(row.status) ? 'terminal' : 'live',
      lifecycle: isSyntheticLifecycleJob(jobs.get(row.record_id) ?? ''),
    })),
    namers:
      naming?.action === 'proceed-named'
        ? namers.filter((namer) => namer.kind !== 'cursor')
        : namers,
    closingRunId: null,
  })
  if (decision.kind === 'release') return decision
  return { kind: 'hold', reason: heldDecisionText(path, decision.decision) }
}

/** After the owner's release, drop every other claim on the path in one transaction. */
export function clearOtherClaims(
  path: string,
  claimants: readonly Claimant[],
  clearRunIds: readonly string[],
  intent: CloseOutIntent,
  outcome: 'released' | 'absent',
): void {
  const settledAt = nowIso()
  writeTransaction(() => {
    for (const runId of clearRunIds) {
      const spellings = claimants
        .filter((c) => c.record_id === runId)
        .map((c) => c.worktree ?? path)
      const root = runRootRecord(runId)
      if (!root) continue
      if (spellings.length > 0)
        db()
          .query(
            `UPDATE run SET worktree=NULL WHERE record_id=? AND worktree IN (${spellings.map(() => '?').join(',')})`,
          )
          .run(runId, ...spellings)
      settleClaims(db(), {
        rootRunId: root.rootRunId,
        kind: 'worktree',
        state: outcome,
        settledAt,
        allocationKey: path,
        ...claimSettlement(
          `claim cleared with the release of ${path}`,
          `close-out:${intent}`,
          sessionId(),
        ),
      })
    }
  })
}
