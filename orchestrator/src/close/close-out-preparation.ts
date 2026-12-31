// concern: asynchronous close-out preparation
/** Captures inputs needed by synchronous close-out coordination. */

import { existsSync, realpathSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusalLine } from '../../../shared/refusal.ts'
import { db } from '../database/db.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { conversationWorktreeSpellings } from '../resources/resource-ownership.ts'
import { shellWord, workflowCursorReference } from '../workflow/workflow-cursor-format.ts'
import {
  clearOpenCursorWorktreesAtPath,
  openCursorWorktrees,
  openCursorWorktreesAtSpellings,
  RemovedWorktreeHeldByFlows,
} from '../workflow/workflow-cursor-worktrees.ts'
import { pointerMustClear, type ResourceTeardownResult } from './absent-tree-close-out.ts'
import type { CloseOutResult } from './close-out-report.ts'

export type CloseOutTaskFlowClient = RecordTaskFlowClient

export type CloseOutPreparation = {
  cursorWorktrees: Awaited<ReturnType<typeof openCursorWorktrees>>
  taskFlowClient?: RecordTaskFlowClient
}

export type CursorWorktreeCleanupFailure = {
  failure: string
  remedy: string
}

export function finishCursorWorktreeClear(
  result: CloseOutResult & ResourceTeardownResult,
  cleanup: CursorWorktreeCleanupFailure | null,
): CloseOutResult {
  delete result.resourceTeardownCompleted
  delete result.resourceTeardownFailed
  return cleanup
    ? { ...result, cursorCleanupFailure: cleanup.failure, cursorCleanupRemedy: cleanup.remedy }
    : result
}

export async function prepareCloseOut(
  taskFlowClient?: RecordTaskFlowClient,
): Promise<CloseOutPreparation> {
  return { cursorWorktrees: await openCursorWorktrees(db(), taskFlowClient), taskFlowClient }
}

export function conversationRootAndWorktree(runId: string): {
  rootRecordId: string
  worktree: string | null
} {
  const row = db()
    .query(
      'SELECT COALESCE(parent_run_record_id,record_id) root_record_id,worktree FROM run WHERE record_id=?',
    )
    .get(runId) as { root_record_id: string; worktree: string | null } | null
  if (!row) throw new Error(`no run ${runId}`)
  const root = db().query('SELECT worktree FROM run WHERE record_id=?').get(row.root_record_id) as {
    worktree: string | null
  } | null
  return { rootRecordId: row.root_record_id, worktree: row.worktree ?? root?.worktree ?? null }
}

export function prepareCursorWorktreeClear(
  runId: string,
  preparation: CloseOutPreparation,
): (
  result: CloseOutResult & ResourceTeardownResult,
) => Promise<CursorWorktreeCleanupFailure | null> {
  const root = conversationRootAndWorktree(runId)
  const worktree = root.worktree
  const spellings = conversationWorktreeSpellings(db(), root.rootRecordId)
  if (worktree && existsSync(worktree)) {
    const identity = realpathSync(worktree)
    const cursorSpellings = preparation.cursorWorktrees.flatMap((cursor) => {
      try {
        return realpathSync(cursor.worktree) === identity ? [cursor.worktree] : []
      } catch {
        return []
      }
    })
    spellings.set(worktree, [
      ...new Set([...(spellings.get(worktree) ?? [worktree]), ...cursorSpellings]),
    ])
  }
  return async (result) => {
    if (
      !result.worktree ||
      !pointerMustClear(result.outcome, result.worktree) ||
      result.resourceTeardownFailed
    )
      return null
    const capturedSpellings = spellings.get(result.worktree) ?? [result.worktree]
    try {
      await clearOpenCursorWorktreesAtPath(capturedSpellings, db(), preparation.taskFlowClient)
      return null
    } catch (cause) {
      return await cursorWorktreeCleanupFailure(cause, result, capturedSpellings, preparation)
    }
  }
}

const flowRecovery = 'Restore the worktree at its recorded path before resuming the flow.'

async function cursorWorktreeCleanupFailure(
  cause: unknown,
  result: CloseOutResult,
  capturedSpellings: readonly string[],
  preparation: CloseOutPreparation,
): Promise<CursorWorktreeCleanupFailure> {
  const detail = cause instanceof Error ? cause.message : String(cause)
  const removed = `the tree at ${result.worktree} was ${result.outcome}`
  const failure = (message: string, remedy: string) => ({
    failure: renderRefusalLine(
      refusal('close.worktree-pointers-uncleared', message, { kind: 'edit', text: remedy }),
    ),
    remedy,
  })
  if (cause instanceof RemovedWorktreeHeldByFlows)
    return failure(`${removed} and ${detail}`, flowRecovery)

  const spellingSet = new Set(capturedSpellings)
  let uncleared = preparation.cursorWorktrees.filter((cursor) => spellingSet.has(cursor.worktree))
  try {
    uncleared = await openCursorWorktreesAtSpellings(
      capturedSpellings,
      db(),
      preparation.taskFlowClient,
    )
  } catch {
    // The preparation snapshot names the pointers that may need manual repair.
  }
  const names = uncleared.map((row) => `${row.flow ? 'flow' : 'cursor'} ${row.number}`).join(', ')
  const remedy = uncleared
    .map((row) =>
      row.flow
        ? flowRecovery
        : `${PLATFORM_SLUG} workflow step ${shellWord(row.workflow)}` +
          `${workflowCursorReference(row.number, row.project).cli}` +
          ` --arg ${shellWord('worktree=<tree>')}`,
    )
    .join('; ')
  return failure(
    `${removed} but the worktree pointers for ${names || 'the affected cursors'} could not be cleared: ${detail}`,
    remedy || 'rebind each affected cursor with --arg worktree=<tree>',
  )
}
