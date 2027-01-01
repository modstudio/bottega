// concern: workflow change-bound arguments
/** Expands a cursor's durable change identity into its workflow's current tree handles. */

import type { Database } from 'bun:sqlite'
import { db } from '../database/db.ts'
import type { WorkflowAutonomyResolution } from './autonomy.ts'
import { type CursorChangeBinding, namedTreeHandlesNotice } from './workflow-cursor-format.ts'
import {
  type ChangeTreeHandles,
  changeTreeResolver,
  namedTreeHandles,
  selectChangeTreeHandles,
  type WorkflowChangeTreeResolver,
} from './workflow-cursor-worktrees.ts'
import { TREE_ARGUMENT_NAMES } from './workflow-tree-handles.ts'
import type { WorkflowSelection } from './workflow-version-selection.ts'
import { composeWorkflow } from './workflows.ts'

export type ExpandedCursorArguments = CursorChangeBinding & {
  args: Record<string, string>
}

/** Replace one durable change identity with the supplied current tree handles. */
export function expandChangeBoundArguments(
  stored: Record<string, string>,
  handles: ChangeTreeHandles | null,
  declared: ReadonlySet<string>,
): Record<string, string> {
  if (typeof stored.change !== 'string' || !stored.change.trim()) return stored
  const expanded = { ...stored }
  delete expanded.change
  const selected = selectChangeTreeHandles(namedTreeHandles(stored), handles)
  for (const name of TREE_ARGUMENT_NAMES) {
    if (!declared.has(name)) continue
    const value = selected[name]
    if (value === null) delete expanded[name]
    else expanded[name] = value
  }
  return expanded
}

type CursorArgumentInput = {
  stored: Record<string, string>
  workflow: string
  project: string
  mode?: string
  database?: Database
  selection?: WorkflowSelection
  autonomy?: WorkflowAutonomyResolution
  resolveChange?: WorkflowChangeTreeResolver
  rowChange?: string | null
}

export async function expandedCursorArguments(
  input: CursorArgumentInput,
): Promise<ExpandedCursorArguments> {
  return (await readCursorArguments(input)).expanded
}

/** Read the recorded handles once for both rendering and argument storage. */
export async function readCursorArguments(input: CursorArgumentInput): Promise<{
  expanded: ExpandedCursorArguments
  recordedTree: ChangeTreeHandles | null
}> {
  const storedChange = input.stored.change
  const boundChange =
    input.rowChange ?? (typeof storedChange === 'string' ? storedChange.trim() : '')
  if (!boundChange)
    return {
      expanded: { args: input.stored, boundChange: null, treeState: 'resolved' },
      recordedTree: null,
    }

  const database = input.database ?? db()
  const stored = { ...input.stored, change: boundChange }
  const withoutHandles = { ...input.stored }
  delete withoutHandles.change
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
  const resolveChange = changeTreeResolver(database, input.resolveChange)
  let handles: ChangeTreeHandles | null
  try {
    handles = await resolveChange(input.project, boundChange)
  } catch {
    return {
      expanded: { args: withoutHandles, boundChange, treeState: 'unseen' },
      recordedTree: null,
    }
  }
  const args = expandChangeBoundArguments(stored, handles, declared)
  const resolved = TREE_ARGUMENT_NAMES.some((name) => declared.has(name) && args[name])
  const treeNotice = namedTreeHandlesNotice(namedTreeHandles(stored), handles)
  return {
    expanded: {
      args,
      boundChange,
      treeState: resolved ? 'resolved' : 'absent',
      ...(treeNotice ? { treeNotice } : {}),
    },
    recordedTree: handles,
  }
}
