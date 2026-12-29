// concern: change-tree holder composition

import { runTreeHolderDecision } from '../lifecycle/may-release.ts'
import type { ReadTreeHolders, TreeHolderSnapshot } from '../lifecycle/reconciler.ts'
import {
  reclaimMachineChangeTree as reclaim,
  reconcileMachineChangeTrees as reconcile,
  releaseChangeTreeByPath as release,
} from '../lifecycle/reconciler-adapter.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import type { ReleaseChangeTree } from './close-out-change-tree.ts'
import type { CloseOutTaskFlowClient } from './close-out-preparation.ts'
import type { CloseOutResult } from './close-out-report.ts'
import { treeHolders } from './tree-keep.ts'
import {
  applyIssueLeaseAuthority,
  type CloseOutIntentAuthority,
  closeOutIntentAuthority,
} from './tree-keep-decision.ts'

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
  releaseOwnIssueLease = false,
  issueLease: CloseOutIntentAuthority['issueLease'] = 'hold',
): ReadTreeHolders {
  return async () => {
    try {
      const cursors = await openCursorWorktrees(undefined, taskFlowClient)
      return (path) =>
        applyIssueLeaseAuthority(
          treeHolders(path, excludedRoot, cursors, releaseOwnIssueLease),
          issueLease,
        )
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

export const releaseChangeTreeByPath: ReleaseChangeTree = (input) => {
  const { namedTree, issueLease } = closeOutIntentAuthority(input.intent)
  return release({
    path: input.path,
    holderId: input.holderId,
    authority: namedTree === 'landed' && input.landingProven ? 'proceed' : namedTree,
    readTreeHolders: cursorHolderReader(
      input.excludedRoot,
      input.taskFlowClient,
      input.releaseOwnIssueLease,
      issueLease,
    ),
  })
}

/** The sweep releases a recorded tree no run names, so a cursor or live run still holds it. */
export function releaseSweptChangeTree(input: { path: string }) {
  return release({ path: input.path, authority: 'hold', readTreeHolders: cursorHolderReader() })
}
