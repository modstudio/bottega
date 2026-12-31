// concern: workflow change-bound arguments
/** Expands a cursor's durable change identity into its workflow's current tree handles. */

import type { Database } from 'bun:sqlite'
import { db } from '../database/db.ts'
import type { WorkflowAutonomyResolution } from './autonomy.ts'
import type { CursorChangeBinding } from './workflow-cursor-format.ts'
import {
  type ChangeTreeHandles,
  recordedChangeTreeResolver,
  type WorkflowChangeTreeResolver,
  workflowCursorStoredArgs,
} from './workflow-cursor-worktrees.ts'
import type { WorkflowSelection } from './workflow-version-selection.ts'
import { composeWorkflow } from './workflows.ts'

export type ExpandedCursorArguments = CursorChangeBinding & {
  args: Record<string, string>
}

/** Read the normalized change identity from defensive stored cursor arguments. */
export function workflowCursorBoundChange(encoded: string): string | null {
  const change = workflowCursorStoredArgs(encoded)?.change
  return typeof change === 'string' && change.trim() ? change.trim() : null
}

/** The change a listed row belongs to: a flow is its own change, a cursor names one in its arguments. */
export function listedRowChange(row: {
  args: string
  listed_flow?: { id: string }
}): string | null {
  return row.listed_flow?.id ?? workflowCursorBoundChange(row.args)
}

/** Replace one durable change identity with the supplied current tree handles. */
export function expandChangeBoundArguments(
  stored: Record<string, string>,
  handles: ChangeTreeHandles,
): Record<string, string> {
  const change = typeof stored.change === 'string' ? stored.change.trim() : ''
  if (!change) return stored
  const expanded = { ...stored }
  delete expanded.change
  if (!expanded.branch && handles.branch !== null) expanded.branch = handles.branch
  if (!expanded.worktree && handles.worktree !== null) expanded.worktree = handles.worktree
  return expanded
}

/** Own the stored-cursor-arguments to workflow-composition-arguments conversion. */
export async function expandedCursorArguments(input: {
  stored: Record<string, string>
  workflow: string
  project: string
  mode?: string
  database?: Database
  selection?: WorkflowSelection
  autonomy?: WorkflowAutonomyResolution
  resolveChange?: WorkflowChangeTreeResolver
}): Promise<ExpandedCursorArguments> {
  const boundChange = typeof input.stored.change === 'string' ? input.stored.change.trim() : ''
  if (!boundChange) return { args: input.stored, boundChange: null, treeState: 'resolved' }

  const database = input.database ?? db()
  const withoutHandles = expandChangeBoundArguments(input.stored, {
    branch: null,
    worktree: null,
  })
  const shape = composeWorkflow(
    input.workflow,
    input.project,
    input.mode,
    withoutHandles,
    database,
    { ...input.selection, previewOnly: true },
    input.autonomy,
  )
  const declared = new Set(shape.declaredArguments.map(({ name }) => name))
  const resolveChange =
    input.resolveChange ??
    ((project: string, change: string) => recordedChangeTreeResolver(project, change, database))
  let handles: ChangeTreeHandles | null
  try {
    handles = await resolveChange(input.project, boundChange)
  } catch {
    return { args: withoutHandles, boundChange, treeState: 'unseen' }
  }
  const relevant = {
    branch: declared.has('branch') ? (handles?.branch ?? null) : null,
    worktree: declared.has('worktree') ? (handles?.worktree ?? null) : null,
  }
  const needsHandle = declared.has('branch') || declared.has('worktree')
  return {
    args: expandChangeBoundArguments(input.stored, relevant),
    boundChange,
    treeState:
      handles === null || (needsHandle && relevant.branch === null && relevant.worktree === null)
        ? 'absent'
        : 'resolved',
  }
}
