// concern: change-tree holder composition

import { runTreeHolderDecision } from '../lifecycle/may-release.ts'
import type { ReadTreeHolders, TreeHolderSnapshot } from '../lifecycle/reconciler.ts'
import {
  reclaimMachineChangeTree as reclaim,
  reconcileMachineChangeTrees as reconcile,
  releaseChangeTreeByPath as release,
} from '../lifecycle/reconciler-adapter.ts'
import { holdersForNamers } from '../lifecycle/run-tree-namers.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import type { CloseOutTaskFlowClient } from './close-out-preparation.ts'
import type { CloseOutResult } from './close-out-report.ts'
import { treeKeepNamers } from './tree-keep.ts'
import { type CloseOutIntent, closeOutIntentAuthority } from './tree-keep-decision.ts'

function unreadableCursors(cause: unknown): ReturnType<TreeHolderSnapshot> {
  return [{ kind: 'unreadable', what: `open workflow cursors (${String(cause)})` }]
}

export function unreadableCloseOutResult(
  root: { rootRecordId: string; worktree: string | null },
  cause: unknown,
): CloseOutResult {
  const decision = runTreeHolderDecision(unreadableCursors(cause))
  if (decision?.kind !== 'stop') throw new Error('unreadable cursors must stop teardown')
  return {
    runId: root.rootRecordId,
    worktree: root.worktree,
    outcome: 'held',
    detail: `${decision.reason}; ${decision.remedy}`,
  }
}

function cursorHolderReader(
  excludedRoot: string | null = null,
  taskFlowClient?: CloseOutTaskFlowClient,
): ReadTreeHolders {
  return async () => {
    try {
      const cursors = await openCursorWorktrees(undefined, taskFlowClient)
      return (path) => holdersForNamers(treeKeepNamers(path, excludedRoot, cursors), null)
    } catch (cause) {
      return () => unreadableCursors(cause)
    }
  }
}

export function reconcileMachineChangeTrees(selector?: string) {
  return reconcile({ selector, readTreeHolders: cursorHolderReader() })
}

export function reclaimMachineChangeTree(selector: string) {
  return reclaim(selector, cursorHolderReader())
}

export function releaseChangeTreeByPath(input: {
  path: string
  holderId?: string
  excludedRoot?: string
  intent?: CloseOutIntent
  landingProven?: boolean
  taskFlowClient?: CloseOutTaskFlowClient
}) {
  const { namedTree } = closeOutIntentAuthority(input.intent ?? 'sweep')
  const authority =
    namedTree === 'hold'
      ? 'automatic'
      : namedTree === 'landed' && !input.landingProven
        ? 'landed'
        : 'deliberate'
  return release({
    path: input.path,
    holderId: input.holderId,
    authority,
    readTreeHolders: cursorHolderReader(input.excludedRoot, input.taskFlowClient),
  })
}
