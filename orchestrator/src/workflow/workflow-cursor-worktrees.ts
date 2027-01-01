// concern: workflow cursor worktree ownership
/** Reads open cursor worktrees and clears pointers to trees after removal. */

import type { Database } from 'bun:sqlite'
import { db, nowIso } from '../database/db.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { projectByName } from '../project/project-read.ts'
import { lifecycleProjectClient } from '../record/lifecycle-client-selection.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import type { RecordWriteDestination } from '../record/record-api-client-paths.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowIntentInput, TaskFlowOpenStageWorktreeRow } from './task-flow-store-types.ts'
import type { ArgumentReboundEvent, CursorTrailEntry } from './workflow-cursor-trail.ts'
import {
  type ChangeTreeHandles,
  differingTreeHandles,
  TREE_ARGUMENT_NAMES,
} from './workflow-tree-handles.ts'

export type { ChangeTreeHandles } from './workflow-tree-handles.ts'

export type OpenCursorWorktree = {
  number: number
  workflow: string
  project: string
  worktree: string
  flow?: true
}

export type CursorWorktreeTaskFlowClient = RecordTaskFlowClient

type OpenCursorWorktreeRow = TaskFlowOpenStageWorktreeRow & { worktree: string }

/** Read the claim handles carried by one cursor without trusting stored argument JSON. */
function workflowCursorStoredArgs(args: string): Record<string, unknown> | null {
  try {
    return JSON.parse(args) as Record<string, unknown>
  } catch {
    return null
  }
}

export function namedTreeHandles(args: Record<string, unknown> | null): ChangeTreeHandles {
  const handle = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim() : null
  return {
    branch: handle(args?.branch),
    worktree: handle(args?.worktree),
  }
}

/** Read the branch and worktree carried by one cursor as normalized optional handles. */
export function workflowCursorBranchAndWorktree(args: string): ChangeTreeHandles {
  return namedTreeHandles(workflowCursorStoredArgs(args))
}

export function selectChangeTreeHandles(
  named: ChangeTreeHandles,
  recorded: ChangeTreeHandles | null,
): ChangeTreeHandles {
  return {
    branch: named.branch ?? recorded?.branch ?? null,
    worktree: named.worktree ?? recorded?.worktree ?? null,
  }
}

export function omitMatchingTreeArguments(
  args: Record<string, string>,
  recorded: ChangeTreeHandles | null | undefined,
  stored?: Record<string, unknown> | null,
): Record<string, string> {
  if (recorded?.worktree == null) return args
  const named = namedTreeHandles(args)
  const differences = differingTreeHandles(named, recorded)
  const remaining = { ...args }
  for (const name of TREE_ARGUMENT_NAMES) {
    if (stored?.[name] === undefined && named[name] !== null && differences[name] === null)
      delete remaining[name]
  }
  return remaining
}

export function workflowCursorBoundChange(encoded: string): string | null {
  const change = workflowCursorStoredArgs(encoded)?.change
  return typeof change === 'string' && change.trim() ? change.trim() : null
}

/** A flow is its own change. A cursor can name a change in its arguments. */
export function rowChange(row: { args: string; listed_flow?: { id: string } }): string | null {
  return (
    row.listed_flow?.id ?? (isFlowCursor(row) ? row.record_id : workflowCursorBoundChange(row.args))
  )
}

export async function suppliedCursorTreeArguments(
  row: { args: string; project: string },
  args: Record<string, string>,
  database: Database,
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<Record<string, string>> {
  const change = rowChange(row)
  if (!change || !TREE_ARGUMENT_NAMES.some((name) => name in args)) return args
  try {
    const recorded = await changeTreeResolver(database, resolveChange)(row.project, change)
    return omitMatchingTreeArguments(args, recorded, workflowCursorStoredArgs(row.args))
  } catch {
    return args
  }
}

export type WorkflowChangeTreeResolver = (
  project: string,
  changeId: string,
) => Promise<ChangeTreeHandles | null>

export function changeTreeResolver(
  database: Database,
  resolveChange?: WorkflowChangeTreeResolver,
): WorkflowChangeTreeResolver {
  return (
    resolveChange ?? ((project, change) => recordedChangeTreeResolver(project, change, database))
  )
}

export async function recordedChangeTreeResolver(
  projectName: string,
  changeId: string,
  database: Database,
  hostedClient?: RecordApiClient,
): Promise<ChangeTreeHandles | null> {
  const project = projectByName(projectName, database)
  if (!project) return null
  const { client, destination } = await lifecycleProjectClient(project, {
    database,
    hostedClient,
  })
  return lifecycleChangeTreeHandles(client, destination, changeId)
}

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

/** Resolve legacy path args or the tree resource named by a lifecycle change. */
export async function resolveWorkflowCursorBranchAndWorktree(
  args: string,
  project: string,
  database: Database = db(),
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<ChangeTreeHandles> {
  const change = workflowCursorBoundChange(args)
  const named = workflowCursorBranchAndWorktree(args)
  return change
    ? selectChangeTreeHandles(
        named,
        await changeTreeResolver(database, resolveChange)(project, change),
      )
    : named
}

/** Read the normalized worktree carried by one selected cursor. */
export async function workflowCursorWorktreeByRecordId(
  cursorRecordId: string | undefined,
  database: Database = db(),
  client?: RecordTaskFlowClient,
  project?: string,
): Promise<string | null> {
  if (!cursorRecordId) return null
  const row = await taskFlowReadStore(
    database,
    client,
    project ? { project } : undefined,
  ).stageByRecordId(cursorRecordId)
  if (!row) return null
  const named = workflowCursorBranchAndWorktree(row.args)
  if (named.worktree !== null) return named.worktree
  const change = rowChange(row)
  return change
    ? ((await changeTreeResolver(database)(row.project, change))?.worktree ?? null)
    : null
}

export async function workflowCursorClaimHandles(
  args: string,
  project: string,
  database: Database = db(),
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<string[]> {
  const handles = await resolveWorkflowCursorBranchAndWorktree(
    args,
    project,
    database,
    resolveChange,
  )
  return [handles.worktree, handles.branch].filter((value): value is string => value !== null)
}

/** Read normalized open cursor worktrees in the store's project/number order. */
async function readOpenCursorWorktreeRows(
  database: Database,
  client?: RecordTaskFlowClient,
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<OpenCursorWorktreeRow[]> {
  const resolved: OpenCursorWorktreeRow[] = []
  for (const row of await taskFlowReadStore(database, client).openStageWorktrees()) {
    const args = workflowCursorStoredArgs(row.args)
    const worktrees = new Set([namedTreeHandles(args).worktree])
    if (row.listed_flow) {
      for (const path of row.listed_flow.treePaths) worktrees.add(path)
    } else {
      const change = rowChange(row)
      if (change)
        worktrees.add(
          (await changeTreeResolver(database, resolveChange)(row.project, change))?.worktree ??
            null,
        )
    }
    for (const worktree of worktrees) if (worktree) resolved.push({ ...row, worktree })
  }
  return resolved
}

function publicOpenCursorWorktree(row: OpenCursorWorktreeRow): OpenCursorWorktree {
  return {
    number: row.number,
    workflow: row.workflow,
    project: row.project,
    worktree: row.worktree,
    ...(row.listed_flow ? { flow: true } : {}),
  }
}

/** Select normalized open cursor worktrees whose handle uses a captured spelling. */
async function readOpenCursorWorktreeRowsAtSpellings(
  capturedSpellings: readonly string[],
  database: Database,
  client?: RecordTaskFlowClient,
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<OpenCursorWorktreeRow[]> {
  const spellings = new Set(capturedSpellings)
  return (await readOpenCursorWorktreeRows(database, client, resolveChange)).filter((row) =>
    spellings.has(row.worktree),
  )
}

export async function openCursorWorktrees(
  database: Database = db(),
  client?: RecordTaskFlowClient,
): Promise<OpenCursorWorktree[]> {
  return (await readOpenCursorWorktreeRows(database, client)).map(publicOpenCursorWorktree)
}

/** Read open cursors whose stored worktree uses a captured tree spelling. */
export async function openCursorWorktreesAtSpellings(
  capturedSpellings: readonly string[],
  database: Database = db(),
  client?: RecordTaskFlowClient,
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<OpenCursorWorktree[]> {
  return (
    await readOpenCursorWorktreeRowsAtSpellings(capturedSpellings, database, client, resolveChange)
  ).map(publicOpenCursorWorktree)
}

export class RemovedWorktreeHeldByFlows extends Error {
  constructor(flowNames: string[]) {
    super(`the removed worktree is still referenced by ${flowNames.join(', ')}`)
  }
}

/** Clear open cursor claims that point at a tree which has just been removed. */
export async function clearOpenCursorWorktreesAtPath(
  capturedSpellings: readonly string[],
  database: Database = db(),
  client?: RecordTaskFlowClient,
  resolveChange?: WorkflowChangeTreeResolver,
): Promise<number> {
  const rows = await readOpenCursorWorktreeRowsAtSpellings(
    capturedSpellings,
    database,
    client,
    resolveChange,
  )
  const heldFlows = new Map<string, string>()
  let cleared = 0
  for (const row of rows) {
    if (row.listed_flow) {
      heldFlows.set(row.record_id, `flow ${row.number} in ${row.project}`)
      continue
    }
    const args = JSON.parse(row.args) as Record<string, string>
    // Steps after a merge still require the name, and a path that is gone holds nothing.
    if (typeof args.change === 'string' && args.change.trim()) continue
    const oldValue = args.worktree!
    delete args.worktree
    const at = nowIso()
    const closed = JSON.parse(row.closed) as CursorTrailEntry[]
    const rebound: ArgumentReboundEvent = {
      event: 'argument-rebound',
      name: 'worktree',
      oldValue,
      newValue: '',
      at,
    }
    closed.push(rebound)
    const payload: TaskFlowIntentInput<'stage-update'> = {
      requestId: taskFlowRequestId('stage-update', [row.record_id, String(row.revision)]),
      stages: [
        {
          id: row.record_id,
          expectedRevision: row.revision,
          values: { arguments: args, closedStepNotes: closed, updatedAt: at },
        },
      ],
    }
    await saveTaskFlow('stage-update', payload, {
      target: taskFlowWriteTarget(row.project, database),
      client,
    })
    cleared += 1
  }
  if (heldFlows.size) throw new RemovedWorktreeHeldByFlows([...heldFlows.values()])
  return cleared
}
