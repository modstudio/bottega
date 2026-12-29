// concern: branches
/** Settles branch claims only after cleanup proves the minted ref is gone. */

import type { Database } from 'bun:sqlite'
import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import { type GitRefObservation, observeGitRef } from '../git/git-environment.ts'
import {
  type ClaimSettlementVerb,
  claimSettlement,
  settleClaims,
} from '../resources/resource-claims.ts'
import type { Worktree } from '../worktree/worktree-types.ts'

type SettlementOptions = {
  database?: Database
  observeRef?: (repository: string, ref: string) => GitRefObservation
}

export function settleDeletedMintedBranch(
  repository: string,
  branch: string,
  rootRunId: string,
  verb: ClaimSettlementVerb,
  options: SettlementOptions = {},
): void {
  const ref = `refs/heads/${branch}`
  try {
    if ((options.observeRef ?? observeGitRef)(repository, ref).outcome !== 'absent') return
  } catch {
    return
  }

  const settle = () =>
    settleClaims(options.database ?? db(), {
      rootRunId,
      kind: 'branch',
      state: 'released',
      settledAt: nowIso(),
      allocationKey: ref,
      ...claimSettlement(`deleted ${ref}`, verb, sessionId()),
    })
  if (options.database) settle()
  else writeTransaction(settle)
}

export function settleCreateTimeBranchCleanup(
  worktree: Worktree,
  runId: string,
  options: SettlementOptions = {},
): void {
  if (!worktree.mintedBranch) return
  const run = (options.database ?? db())
    .query<{ rootId: string }, [string]>(
      'SELECT COALESCE(parent_run_record_id,record_id) AS rootId FROM run WHERE record_id=?',
    )
    .get(runId)
  if (!run) return
  settleDeletedMintedBranch(
    worktree.repoRoot,
    worktree.mintedBranch,
    run.rootId,
    'create-cleanup',
    options,
  )
}
