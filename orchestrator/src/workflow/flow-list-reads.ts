// concern: merge authoritative lifecycle flow lists with cursor lists

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleFlowList, ListedLifecycleFlow } from '../../../shared/lifecycle-contract.ts'
import { isOpenStageState } from '../record/record-task-flow-contract.ts'
import { flowClosedSteps, flowStepState } from './flow-cursor-row.ts'
import type {
  TaskFlowCloseOutStageRow,
  TaskFlowCursorLifecycleRow,
  TaskFlowListedStageRow,
  TaskFlowOpenStageWorktreeRow,
  TaskFlowStageCursorRow,
  TaskFlowStageListInput,
} from './task-flow-store-types.ts'
import { activeWorkAttempt, listedWork, shipsBranch } from './work-phase.ts'
import type { ChangeTreeHandles } from './workflow-tree-handles.ts'

type Selector = LifecycleFlowList & { project?: string }
type ListFlows = (input: Selector, spaceIds?: readonly string[]) => Promise<ListedLifecycleFlow[]>

function listedFlowStage(flow: ListedLifecycleFlow): TaskFlowListedStageRow {
  const { change, attempts } = flow
  const last = attempts.at(-1)!
  const active = activeWorkAttempt(flow)
  const state = change.outcome
    ? change.outcome === 'done'
      ? 'done'
      : 'abandoned'
    : flowStepState(active?.status ?? last.status)
  return {
    listed_flow: flow,
    id: change.number!,
    record_id: change.id,
    project: flow.project,
    workflow_slug: flow.workflow.slug,
    mode_slug: change.mode,
    workflow_key: change.taskKey ?? '',
    task_record_id: null,
    task_flow_record_id: null,
    instance_id: '',
    session_id: change.ownerSession,
    ordinal: -1,
    step_slug: active?.step ?? last.step!,
    state,
    workflow_version_record_id: change.workflowVersionId!,
    catalogue_version_record_id: change.catalogueVersionId!,
    workflow_version: flow.workflow.version,
    catalogue_version: flow.catalogue.version,
    args: JSON.stringify(change.arguments ?? {}),
    autonomy: null,
    closed: flowClosedSteps(attempts),
    question: null,
    total_steps: 0,
    step_plan: change.stepPlan === null ? null : JSON.stringify(change.stepPlan),
    created_at: change.createdAt,
    updated_at: last.updatedAt,
    enforcement: 'floors',
    opened_machine_id: null,
    taken_over_from_machine_id: null,
    last_advanced_machine_id: change.ownerMachine,
    revision: Date.parse(last.updatedAt),
    handed_off_from_record_id: null,
    open_stage_count: isOpenStageState(state) ? 1 : 0,
    parent_flow_record_id: null,
    question_number: null,
  }
}

type CursorLists = {
  listStages(
    input: TaskFlowStageListInput<TaskFlowStageCursorRow['state']>,
  ): Promise<TaskFlowListedStageRow[]>
  listOpenStages(input: { project?: string; sessionId?: string }): Promise<TaskFlowListedStageRow[]>
  openStageWorktrees(): Promise<TaskFlowOpenStageWorktreeRow[]>
  closeOutShipTaskStage(
    session: string,
    project: string,
    branch: string,
  ): Promise<TaskFlowCloseOutStageRow[]>
  cursorLifecycleForSession(session: string): Promise<TaskFlowCursorLifecycleRow[]>
  keyedStageHistory(input: { since: string }): Promise<TaskFlowStageCursorRow[]>
}

async function merge<T>(
  rows: Promise<T[]>,
  flows: Promise<NoInfer<T>[]>,
  compare?: (left: T, right: T) => number,
): Promise<T[]> {
  const [stored, added] = await Promise.all([rows, flows])
  if (added.length === 0) return stored
  const merged = [...stored, ...added]
  return compare ? merged.sort(compare) : merged
}

function byUpdatedTime(left: TaskFlowListedStageRow, right: TaskFlowListedStageRow): number {
  return left.updated_at.localeCompare(right.updated_at) || left.id - right.id
}

async function recentKeyedFlows(list: ListFlows, since: string): Promise<TaskFlowStageCursorRow[]> {
  const [open, recent] = await Promise.all([list({ open: true }), list({ updatedSince: since })])
  const unique = new Map([...open, ...recent].map((flow) => [flow.id, flow]))
  return [...unique.values()]
    .map(listedFlowStage)
    .filter(
      (row) => row.workflow_key !== '' && (isOpenStageState(row.state) || row.updated_at >= since),
    )
}

type ReadFlowTree = (project: string, changeId: string) => Promise<ChangeTreeHandles | null>

async function shippingFlowsForBranch(
  rows: TaskFlowListedStageRow[],
  branch: string,
  readTree: ReadFlowTree,
): Promise<TaskFlowCloseOutStageRow[]> {
  const shipping = rows.filter((row) => shipsBranch(listedWork(row)))
  const reads = await Promise.allSettled(
    shipping.map(async (row) => readTree(row.project, row.record_id)),
  )
  const matches = reads.flatMap((read, index) => {
    if (read.status === 'rejected') return []
    const row = shipping[index]!
    const args = JSON.parse(row.args) as Record<string, unknown>
    const tree = read.value
    if ((tree?.branch ?? args.branch) !== branch) return []
    return [
      {
        ...row,
        args: JSON.stringify({ ...args, branch, worktree: tree?.worktree ?? args.worktree }),
      },
    ]
  })
  if (matches.length) return matches
  const failed = reads.find((read) => read.status === 'rejected')
  if (failed) {
    const cause: unknown = failed.reason
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`${message}\nRun ${PLATFORM_SLUG} session close-out again`, { cause })
  }
  return matches
}

export function flowListReads(
  cursor: CursorLists & { listFlows: ListFlows },
  readTree: ReadFlowTree,
) {
  const list = cursor.listFlows.bind(cursor)
  const stages = async (input: Selector, spaceIds?: readonly string[]) =>
    (await list(input, spaceIds)).map(listedFlowStage)
  const listStages = (input: Parameters<CursorLists['listStages']>[0]) =>
    merge(
      cursor.listStages(input),
      stages({
        project: input.project,
        session: input.sessionId,
        taskKeys: input.workflowKeys?.slice(),
        open: input.states.every(isOpenStageState),
      }).then((rows) => rows.filter((row) => input.states.includes(row.state))),
      byUpdatedTime,
    )
  return {
    listStages,
    listOpenStages: (input: Parameters<CursorLists['listOpenStages']>[0]) =>
      merge(
        cursor.listOpenStages(input),
        stages({
          project: input.project,
          session: input.sessionId,
          open: true,
        }),
        byUpdatedTime,
      ),
    listCursorStages: cursor.listStages.bind(cursor),
    listOpenCursorStages: cursor.listOpenStages.bind(cursor),
    listOpenMemberFlows: (session: string, spaceIds: readonly string[]) =>
      stages({ session, open: true }, spaceIds),
    openStageWorktrees: () =>
      merge(
        cursor.openStageWorktrees(),
        stages({ open: true }).then((rows) =>
          rows.map((row) => ({
            ...row,
            number: row.id,
            workflow: row.workflow_slug,
          })),
        ),
        (left, right) => left.project.localeCompare(right.project) || left.number - right.number,
      ),
    closeOutShipTaskStage: (session: string, project: string, branch: string) =>
      merge(
        cursor.closeOutShipTaskStage(session, project, branch),
        stages({ session, project, open: true }).then((rows) =>
          shippingFlowsForBranch(rows, branch, readTree),
        ),
        (left, right) => left.id - right.id,
      ),
    cursorLifecycleForSession: (session: string) =>
      merge(
        cursor.cursorLifecycleForSession(session),
        stages({ session }).then((rows) => rows.map((row) => ({ ...row, number: row.id }))),
      ),
    keyedStageHistory: ({ since }: { since: string }) =>
      merge(
        cursor.keyedStageHistory({ since }),
        recentKeyedFlows(list, since),
        (left, right) => left.created_at.localeCompare(right.created_at) || left.id - right.id,
      ),
  }
}
