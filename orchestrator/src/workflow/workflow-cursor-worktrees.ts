// concern: workflow cursor worktree ownership
/** Reads open cursor worktrees and clears pointers to trees after removal. */

import type { Database } from 'bun:sqlite'
import { db, nowIso } from '../database/db.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { projectByName } from '../project/project-read.ts'
import { lifecycleProjectClient } from '../record/lifecycle-client-selection.ts'
import type { RecordApiClient } from '../record/record-api-client.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { taskFlowRequestId } from '../record/record-task-flow-write-contract.ts'
import { taskFlowWriteTarget } from '../record/record-task-flow-write-target.ts'
import { saveTaskFlow } from './task-flow-save.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowIntentInput, TaskFlowOpenStageWorktreeRow } from './task-flow-store-types.ts'
import type { ArgumentReboundEvent, CursorTrailEntry } from './workflow-cursor-trail.ts'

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
export function workflowCursorStoredArgs(args: string): Record<string, unknown> | null {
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

export type ChangeTreeHandles = { branch: string | null; worktree: string | null }
export type WorkflowChangeTreeResolver = (
  project: string,
  changeId: string,
) => Promise<ChangeTreeHandles | null>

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
  resolveChange: WorkflowChangeTreeResolver = (name, change) =>
    recordedChangeTreeResolver(name, change, database),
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
    if (row.listed_flow) {
      const argument = workflowCursorBranchAndWorktree(row.args).worktree
      const worktrees = new Set([argument, ...row.listed_flow.treePaths])
      for (const worktree of worktrees) if (worktree) resolved.push({ ...row, worktree })
      continue
    }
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
