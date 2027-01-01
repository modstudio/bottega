// concern: reading, comparison and clearing of workflow tree handles
import {
  clearLifecycleTreeArguments,
  LIFECYCLE_TREE_ARGUMENTS,
} from '../../../shared/lifecycle-contract.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { RecordWriteDestination } from '../record/record-api-client-paths.ts'

export type ChangeTreeHandles = { branch: string | null; worktree: string | null }

export const TREE_ARGUMENT_NAMES = LIFECYCLE_TREE_ARGUMENTS

/** The branch and worktree a change recorded; a removed worktree keeps its branch. */
export async function lifecycleChangeTreeHandles(
  client: RecordLifecycleClient,
  destination: RecordWriteDestination,
  changeId: string,
): Promise<ChangeTreeHandles | null> {
  const resources = await lifecycleService(client).resources({ changeId }, destination)
  const tree = resources.find((resource) => resource.kind === 'tree')
  return tree
    ? { branch: tree.branch, worktree: tree.observed === 'absent' ? null : tree.path }
    : null
}

/** Return the supplied handles that would override a live recorded tree. */
export function differingTreeHandles(
  named: ChangeTreeHandles,
  recorded: ChangeTreeHandles | null | undefined,
): ChangeTreeHandles {
  if (recorded?.worktree == null) return named
  return {
    branch: named.branch === recorded.branch ? null : named.branch,
    worktree: named.worktree === recorded.worktree ? null : named.worktree,
  }
}

/** Replace old path handles when lifecycle has just made a tree. */
export function changeBoundCursorArguments(
  stored: Readonly<Record<string, string>>,
  change: string | null,
): Record<string, string> {
  const rebound = clearLifecycleTreeArguments(stored)
  if (change === null) delete rebound.change
  else rebound.change = change
  return rebound
}
