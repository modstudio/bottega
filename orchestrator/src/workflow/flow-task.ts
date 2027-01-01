// concern: assign a task to a held lifecycle flow
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleFlowAssign } from '../../../shared/lifecycle-contract.ts'
import { finishFlowTreeRename, precheckFlowTreeBranch } from '../lifecycle/flow-tree-rename.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { openProjectFlowRows } from './current-flow.ts'
import { workflowStepOpen } from './flow-cursor-move.ts'
import { flowCursorRow } from './flow-cursor-row.ts'
import { flowProjectClient } from './flow-cursor-store.ts'
import { flowKindEntry, skippedForTask } from './flow-kind-steps.ts'
import { refusePendingQuestion } from './flow-pending-question.ts'
import { definePinnedFlow } from './flow-read-store.ts'
import type { TaskFlowListedStageRow } from './task-flow-store-types.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import { type CursorTrailEntry, effectiveClosedSteps } from './workflow-cursor-trail.ts'
import { renewOwnedFlow } from './workflow-lease-renewal.ts'
import { readPinnedStepCatalogue, showPinnedWorkflow } from './workflow-pinned-versions.ts'
import type { StepPlan } from './workflow-step-plan.ts'
import { followTaskCursorClaimWithWarning } from './workflow-task-claim.ts'
import { type HubTaskLookup, resolveHubTaskReference } from './workflow-task-reference.ts'

type Flow = TaskFlowListedStageRow & {
  listed_flow: NonNullable<TaskFlowListedStageRow['listed_flow']>
}

type Assignment = {
  project: string
  key: string
  session: string | null | undefined
  cursor?: number
  kind: LifecycleFlowAssign['kind']
  database: Database
  lookup?: HubTaskLookup
}

type Selection = Pick<Assignment, 'project' | 'key' | 'cursor'> & { session: string }

function isFlow(row: TaskFlowListedStageRow): row is Flow {
  return row.listed_flow !== undefined
}

function flowAtNumber(
  rows: readonly TaskFlowListedStageRow[],
  { project, key, cursor }: Pick<Selection, 'project' | 'cursor'> & { key?: string },
): Flow {
  const row = rows.find(({ id }) => id === cursor)
  if (!row)
    throw new Error(
      `no open flow ${cursor} in ${project}; list flows with ${PLATFORM_SLUG} workflow cursors --project ${project}`,
    )
  if (!isFlow(row)) {
    if (key === undefined)
      throw new Error(
        `cursor ${cursor} is a legacy cursor; use ${PLATFORM_SLUG} tree create --name <text> --key ${row.workflow_key || '<KEY>'}`,
      )
    if (row.workflow_key)
      throw new Error(
        `cursor ${cursor} already has task ${row.workflow_key}; choose a flow without a task`,
      )
    const handle = workflowCursorReference(row.id, project).cli
    throw new Error(
      `cursor ${cursor} takes its task through ${PLATFORM_SLUG} workflow compose ${row.workflow_slug}${handle} --mode ${row.mode_slug} --arg key=${key}`,
    )
  }
  return row
}

export async function renewFlowAtNumber(input: {
  project: string
  cursor: number
  session: string
  database: Database
  changeId?: string
  check?: (row: Flow) => void
}): Promise<Flow> {
  const { project, cursor, session, database, changeId, check } = input
  const rows = await openProjectFlowRows(database, project)
  const row = flowAtNumber(
    changeId === undefined ? rows : rows.filter(({ record_id }) => record_id === changeId),
    { project, cursor },
  )
  check?.(row)
  return renewOwnedFlow({ ...row, project }, session, database)
}

function onlyTasklessFlow(rows: readonly TaskFlowListedStageRow[], input: Selection): Flow {
  const { project, session } = input
  const keyless = rows
    .filter(isFlow)
    .filter((row) => row.session_id === session && !row.workflow_key)
  if (!keyless.length)
    throw new Error(
      `this session holds no open flow without a task in ${project}; list flows with ${PLATFORM_SLUG} workflow cursors --project ${project}`,
    )
  if (keyless.length > 1)
    throw new Error(
      `this session holds multiple open flows without tasks: ${keyless
        .map(({ id }) => id)
        .sort((a, b) => a - b)
        .join(', ')}; retry with --cursor <number>`,
    )
  return keyless[0]!
}

/** Finds other open work on the task by key as well as id, because an old cursor may lack the id. */
function refuseOpenWork(
  rows: readonly TaskFlowListedStageRow[],
  selected: Flow,
  task: { key: string; record_id: string },
  project: string,
): void {
  const other = rows.find(
    (row) =>
      row.record_id !== selected.record_id &&
      (row.workflow_key === task.key || row.task_record_id === task.record_id),
  )
  if (!other) return
  const handle = workflowCursorReference(other.id, project).cli
  throw new Error(
    `task ${task.key} already has open ${isFlow(other) ? 'flow' : 'cursor'} ${other.id} (workflow ${other.workflow_slug}, session ${other.session_id ?? '(none)'}); run ${PLATFORM_SLUG} workflow step ${other.workflow_slug}${handle}`,
  )
}

async function requireActiveTask(input: Assignment) {
  const { project, key } = input
  const task = await resolveHubTaskReference(project, key, input.lookup)
  if (!task)
    throw new Error(
      `no task ${key} in ${project}; inspect available tasks with ${PLATFORM_SLUG} task list --project ${project}`,
    )
  if (task.status_category === 'done' || task.status_category === 'dropped')
    throw new Error(`task ${key} is ${task.status ?? task.status_category}; choose an open task`)
  return task
}

/** The list misses a flow with no open step, and one assigned since it was read. */
async function refuseUnlistedFlow(
  { client, destination, project }: Awaited<ReturnType<typeof flowProjectClient>>,
  key: string,
  selected: Flow,
): Promise<void> {
  let after: string | undefined
  do {
    const page = await client.listLifecycleChanges(
      { projectId: project.recordId, taskKey: key, open: true, after },
      destination,
    )
    const other = page.items.find(({ id, number }) => id !== selected.record_id && number !== null)
    if (other)
      throw new Error(
        `task ${key} already has flow ${other.number} (session ${other.ownerSession ?? '(none)'}); run ${PLATFORM_SLUG} change show ${other.id}`,
      )
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
}

async function assignmentMove(
  row: Flow,
  key: string,
  kind: Assignment['kind'],
  project: Awaited<ReturnType<typeof flowProjectClient>>['project'],
  database: Database,
): Promise<LifecycleFlowAssign['move']> {
  const { change, attempts } = row.listed_flow
  const { workflowVersionId, catalogueVersionId } = change
  if (!workflowVersionId || !catalogueVersionId) return undefined
  const workflow = showPinnedWorkflow(workflowVersionId, database)
  const catalogue = readPinnedStepCatalogue(catalogueVersionId, database)
  const entry = flowKindEntry({
    workflow,
    catalogue: catalogue.definition,
    kind,
    project,
    recorded: change.stepPlan as StepPlan | null,
  })
  if (!entry) return undefined
  const definition = definePinnedFlow(change, project, workflow, catalogue)
  const cursor = flowCursorRow(
    change,
    attempts,
    { project: project.name, taskRecordId: null },
    definition,
  )!
  await refusePendingQuestion(cursor, database)
  const attempt = cursor.position.attempt!
  const at = new Date(Math.max(Date.now(), Date.parse(attempt.updatedAt) + 1)).toISOString()
  const closed = new Set(
    effectiveClosedSteps(JSON.parse(cursor.closed) as CursorTrailEntry[]).map(({ slug }) => slug),
  )
  const skipped = entry.shared.flatMap((step, ordinal) =>
    step.slug === cursor.step_slug || !closed.has(step.slug)
      ? [skippedForTask(step, ordinal, key, at)]
      : [],
  )
  if (!entry.shared.some(({ slug }) => slug === cursor.step_slug))
    skipped.push(skippedForTask({ slug: cursor.step_slug }, cursor.ordinal, key, at))
  return {
    expect: { attemptId: attempt.id, updatedAt: attempt.updatedAt },
    pin: {
      mode: kind,
      workflowVersionId,
      catalogueVersionId,
      arguments: {
        ...(change.arguments as Record<string, unknown>),
        ...(entry.declaresKey ? { key } : {}),
      },
      stepPlan: entry.stepPlan,
    },
    close: {
      attemptId: attempt.id,
      status: 'done',
      endedAt: at,
      outputs: [...(Array.isArray(attempt.outputs) ? attempt.outputs : []), ...skipped],
    },
    open: workflowStepOpen(attempt.id, entry.step, 'open', key),
  }
}

export async function assignFlowTask(input: Assignment) {
  const { session, project, database, kind } = input
  if (!session)
    throw new Error('workflow task needs a session; run it in the session that holds the flow')
  const rows = await openProjectFlowRows(database, project)
  const selection = { project, session, key: input.key, cursor: input.cursor }
  const explicit = input.cursor === undefined ? undefined : flowAtNumber(rows, selection)
  const task = await requireActiveTask(input)
  const { key } = task
  const row =
    explicit ??
    rows.filter(isFlow).find((row) => row.session_id === session && row.workflow_key === key) ??
    onlyTasklessFlow(rows, selection)
  const alreadyAssigned = row.workflow_key === key
  if (row.workflow_key && !alreadyAssigned)
    throw new Error(
      `flow ${row.id} already has task ${row.workflow_key}; choose a flow without a task`,
    )
  refuseOpenWork(rows, row, task, project)
  const target = await flowProjectClient(project, database)
  await refuseUnlistedFlow(target, key, row)
  const { client, destination } = target
  const tree = {
    project: target.project,
    change: row.listed_flow.change,
    service: lifecycleService(client),
    destination,
  }
  const move = alreadyAssigned
    ? undefined
    : await assignmentMove(row, key, kind, target.project, database)
  if (!alreadyAssigned) await precheckFlowTreeBranch(tree, key)
  let notice: string | undefined
  // The listed row carries the hosted project name; this machine may register another.
  const held = await renewOwnedFlow({ ...row, project }, session, database, undefined, (line) => {
    notice = line
  })
  let change: typeof tree.change | Awaited<ReturnType<typeof client.assignLifecycleFlow>> =
    held.listed_flow.change
  if (!alreadyAssigned) {
    change = await client.assignLifecycleFlow(
      {
        id: row.record_id,
        session,
        epoch: held.listed_flow.change.epoch,
        taskKey: key,
        kind,
        move,
      },
      destination,
    )
  }
  const renamed = await finishFlowTreeRename({ ...tree, change, database })
  return {
    rename: renamed?.line,
    cursor: row.id,
    key,
    alreadyAssigned,
    ...(move?.open ? { step: move.open.step } : {}),
    ...(notice ? { notice } : {}),
    warning: await followTaskCursorClaimWithWarning({
      project,
      taskKey: key,
      session,
      verb: 'task',
      database,
      retake: `workflow task ${key}${workflowCursorReference(row.id, project).cli}`,
    }),
  }
}
