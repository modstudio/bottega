// concern: assign a task to a held lifecycle flow
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleFlowAssign } from '../../../shared/lifecycle-contract.ts'
import { openProjectFlowRows } from './current-flow.ts'
import { flowProjectClient } from './flow-cursor-store.ts'
import type { TaskFlowListedStageRow } from './task-flow-store-types.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import { renewBoundCursorLease } from './workflow-lease-renewal.ts'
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

function flowAtNumber(rows: readonly TaskFlowListedStageRow[], input: Selection): Flow {
  const { project, session, key, cursor } = input
  const row = rows.find(({ id }) => id === cursor)
  if (!row)
    throw new Error(
      `no open flow ${cursor} in ${project}; list flows with ${PLATFORM_SLUG} workflow cursors --project ${project}`,
    )
  if (!isFlow(row)) {
    if (row.workflow_key)
      throw new Error(
        `cursor ${cursor} already has task ${row.workflow_key}; choose a flow without a task`,
      )
    const handle = workflowCursorReference(row.id, project).cli
    throw new Error(
      `cursor ${cursor} takes its task through ${PLATFORM_SLUG} workflow compose ${row.workflow_slug}${handle} --mode ${row.mode_slug} --arg key=${key}`,
    )
  }
  if (row.session_id !== session)
    throw new Error(
      `flow ${cursor} is held by session ${row.session_id ?? '(none)'}; run the command in the owner session`,
    )
  return row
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

/** A flow with no open step is not listed, but still holds its task until it is closed. */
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
        `task ${key} already has flow ${other.number}, which has no open step (session ${other.ownerSession ?? '(none)'}); run ${PLATFORM_SLUG} change show ${other.id}`,
      )
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
}

export async function assignFlowTask(input: Assignment) {
  const { session, project, database, kind } = input
  if (!session)
    throw new Error('workflow task needs a session; run it in the session that holds the flow')
  const rows = await openProjectFlowRows(database, project)
  const selection = { project, session, key: input.key, cursor: input.cursor }
  const row =
    input.cursor === undefined ? onlyTasklessFlow(rows, selection) : flowAtNumber(rows, selection)
  // The lookup accepts a key in any case; every check and write uses the task's own.
  const task = await requireActiveTask(input)
  const { key } = task
  const alreadyAssigned = row.workflow_key === key
  if (row.workflow_key && !alreadyAssigned)
    throw new Error(
      `flow ${row.id} already has task ${row.workflow_key}; choose a flow without a task`,
    )
  refuseOpenWork(rows, row, task, project)
  const target = await flowProjectClient(project, database)
  await refuseUnlistedFlow(target, key, row)
  const { client, destination } = target
  const epoch = await renewBoundCursorLease({
    row,
    session,
    database,
    lifecycle: client,
    destination,
  })
  if (!alreadyAssigned) {
    await client.assignLifecycleFlow(
      {
        id: row.record_id,
        session,
        epoch: epoch ?? row.listed_flow.change.epoch,
        taskKey: key,
        kind,
      },
      destination,
    )
  } else if (epoch === undefined) {
    throw new Error(
      `flow ${row.id} lost its lease; run ${PLATFORM_SLUG} change show ${row.record_id}`,
    )
  }
  return {
    cursor: row.id,
    key,
    alreadyAssigned,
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
