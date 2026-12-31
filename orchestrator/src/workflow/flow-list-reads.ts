// concern: merge authoritative lifecycle flow lists with cursor lists
import type { LifecycleFlowList, ListedLifecycleFlow } from '../../../shared/lifecycle-contract.ts'
import { isOpenStageState } from '../record/record-task-flow-contract.ts'
import type {
  TaskFlowCloseOutStageRow,
  TaskFlowCursorLifecycleRow,
  TaskFlowListedStageRow,
  TaskFlowOpenStageWorktreeRow,
  TaskFlowStageCursorRow,
  TaskFlowStageListInput,
} from './task-flow-store-types.ts'

type Selector = LifecycleFlowList & { project?: string }
type ListFlows = (input: Selector, spaceIds?: readonly string[]) => Promise<ListedLifecycleFlow[]>

function listedFlowStage(flow: ListedLifecycleFlow): TaskFlowListedStageRow {
  const { change, attempts } = flow
  const last = attempts.at(-1)!
  const attemptState = (
    {
      running: 'running',
      waiting: 'awaiting-ruling',
      done: 'done',
      failed: 'abandoned',
      pending: 'abandoned',
      skipped: 'abandoned',
      compensated: 'abandoned',
    } as const
  )[last.status]
  const state = change.outcome ? (change.outcome === 'done' ? 'done' : 'abandoned') : attemptState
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
    step_slug: last.step!,
    state,
    workflow_version_record_id: change.workflowVersionId!,
    catalogue_version_record_id: change.catalogueVersionId!,
    workflow_version: flow.workflow.version,
    catalogue_version: flow.catalogue.version,
    args: JSON.stringify(change.arguments ?? {}),
    autonomy: null,
    closed: JSON.stringify(
      attempts.flatMap(({ outputs }) => (Array.isArray(outputs) ? outputs : [])),
    ),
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

export function flowListReads(cursor: CursorLists & { listFlows: ListFlows }) {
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
          rows.filter(
            (row) => row.workflow_slug === 'ship-task' && JSON.parse(row.args)?.branch === branch,
          ),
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
