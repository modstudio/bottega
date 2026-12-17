// concern: workflow cursor worktree ownership
/** Reads open cursor worktrees and clears pointers to trees after removal. */

import type { Database } from 'bun:sqlite'
import { db, nowIso, writeTransaction } from '../database/db.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { projectByName } from '../project/project-read.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import {
  taskFlowWriteTarget,
  writeHostedTaskFlow,
} from '../record/record-task-flow-write-client.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowLocalStore, taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowIntentInput, TaskFlowOpenStageWorktreeRow } from './task-flow-store-types.ts'
import type { ArgumentReboundEvent, CursorTrailEntry } from './workflow-cursor-trail.ts'

export type OpenCursorWorktree = {
  number: number
  workflow: string
  project: string
  worktree: string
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

/** Read the branch and worktree carried by one cursor as normalized optional handles. */
export function workflowCursorBranchAndWorktree(args: string): {
  branch: string | null
  worktree: string | null
} {
  const parsed = workflowCursorStoredArgs(args)
  const handle = (value: unknown) =>
    typeof value === 'string' && value.trim() ? value.trim() : null
  return {
    branch: handle(parsed?.branch),
    worktree: handle(parsed?.worktree),
  }
}

type ChangeTreeHandles = { branch: string | null; worktree: string | null }
export type WorkflowChangeTreeResolver = (
  project: string,
  changeId: string,
) => Promise<ChangeTreeHandles | null>

export type ExpandedCursorArguments = {
  args: Record<string, string>
  boundChange: string | null
  missingTree: boolean
}

/** Replace one durable change identity with its current tree handles for composition. */
export function expandChangeBoundArguments(
  stored: Record<string, string>,
  handles: ChangeTreeHandles,
  declaredNames: ReadonlySet<string>,
): Record<string, string> {
  const change = typeof stored.change === 'string' ? stored.change.trim() : ''
  if (!change) return stored
  const expanded = { ...stored }
  delete expanded.change
  if (declaredNames.has('branch') && !expanded.branch && handles.branch !== null)
    expanded.branch = handles.branch
  if (declaredNames.has('worktree') && !expanded.worktree && handles.worktree !== null)
    expanded.worktree = handles.worktree
  return expanded
}

export async function hostedChangeTreeResolver(
  projectName: string,
  changeId: string,
  database: Database,
  client: RecordApiClient = recordApiClient(),
): Promise<ChangeTreeHandles | null> {
  const project = projectByName(projectName, database)
  if (!project) return null
  const destination = {
    destinationSpaceId: await requireProjectRecordDestination(
      project.name,
      project.settings,
      client,
    ),
  }
  const resources = await lifecycleService(client).resources({ changeId }, destination)
  const tree = resources.find((resource) => resource.kind === 'tree')
  return tree ? { branch: tree.branch, worktree: tree.path } : null
}

/** Resolve a cursor's durable change identity into arguments accepted by its workflow. */
export async function expandedCursorArguments(
  stored: Record<string, string>,
  project: string,
  declaredNames: ReadonlySet<string>,
  database: Database = db(),
  resolveChange: WorkflowChangeTreeResolver = (name, change) =>
    hostedChangeTreeResolver(name, change, database),
): Promise<ExpandedCursorArguments> {
  const boundChange = typeof stored.change === 'string' ? stored.change.trim() : ''
  if (!boundChange) return { args: stored, boundChange: null, missingTree: false }
  let handles: ChangeTreeHandles | null = null
  try {
    handles = await resolveChange(project, boundChange)
  } catch {
    // Resolution failure is represented as a missing tree so composition can report missing args.
  }
  return {
    args: expandChangeBoundArguments(
      stored,
      handles ?? { branch: null, worktree: null },
      declaredNames,
    ),
    boundChange,
    missingTree: handles === null,
  }
}

/** Resolve legacy path args or the tree resource named by a lifecycle change. */
export async function resolveWorkflowCursorBranchAndWorktree(
  args: string,
  project: string,
  database: Database = db(),
  resolveChange: WorkflowChangeTreeResolver = (name, change) =>
    hostedChangeTreeResolver(name, change, database),
): Promise<ChangeTreeHandles> {
  const parsed = workflowCursorStoredArgs(args)
  const change = typeof parsed?.change === 'string' ? parsed.change.trim() : ''
  if (!change) return workflowCursorBranchAndWorktree(args)
  return (await resolveChange(project, change)) ?? { branch: null, worktree: null }
}

/** Read the normalized worktree carried by one selected cursor. */
export async function workflowCursorWorktreeByRecordId(
  cursorRecordId: string | undefined,
  database: Database = db(),
  client?: RecordTaskFlowClient,
): Promise<string | null> {
  if (!cursorRecordId) return null
  const row = await taskFlowReadStore(database, client).stageByRecordId(cursorRecordId)
  return row
    ? (await resolveWorkflowCursorBranchAndWorktree(row.args, row.project, database)).worktree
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
    const worktree = (
      await resolveWorkflowCursorBranchAndWorktree(row.args, row.project, database, resolveChange)
    ).worktree
    if (worktree !== null) resolved.push({ ...row, worktree })
  }
  return resolved
}

function publicOpenCursorWorktree(row: OpenCursorWorktreeRow): OpenCursorWorktree {
  return {
    number: row.number,
    workflow: row.workflow,
    project: row.project,
    worktree: row.worktree,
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
  let cleared = 0
  for (const row of rows) {
    const args = JSON.parse(row.args) as Record<string, string>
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
    const hosted = await writeHostedTaskFlow(
      'stage-update',
      payload,
      taskFlowWriteTarget(row.project, database),
      client,
    )
    writeTransaction(
      () => taskFlowLocalStore(database).write('stage-update', payload, hosted),
      database,
    )
    cleared += 1
  }
  return cleared
}
