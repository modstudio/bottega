// concern: assign a task to a held lifecycle flow
import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleFlowAssign } from '../../../shared/lifecycle-contract.ts'
import {
  legacyCursorAtHandle,
  openLegacyCursorForTask,
  openProjectFlowRows,
} from './current-flow.ts'
import { flowProjectClient } from './flow-cursor-store.ts'
import type { TaskFlowListedStageRow } from './task-flow-store-types.ts'
import { workflowCursorReference } from './workflow-cursor-format.ts'
import { renewBoundCursorLease } from './workflow-lease-renewal.ts'
import { followTaskCursorClaim } from './workflow-task-claim.ts'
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

function isFlow(row: TaskFlowListedStageRow): row is Flow {
  return row.listed_flow !== undefined
}

async function selectFlow(input: Assignment, session: string): Promise<Flow> {
  const { project, database, cursor } = input
  if (cursor !== undefined) {
    const legacy = await legacyCursorAtHandle(database, project, cursor)
    if (legacy) {
      const handle = workflowCursorReference(cursor, project).cli
      throw new Error(
        `cursor ${cursor} takes its task through ${PLATFORM_SLUG} workflow compose ${legacy.workflow_slug}${handle} --arg key=${input.key}`,
      )
    }
  }
  const rows = (
    await openProjectFlowRows(database, project, cursor === undefined ? session : undefined)
  ).filter(isFlow)
  if (cursor !== undefined) {
    const selected = rows.find(({ id }) => id === cursor)
    if (!selected)
      throw new Error(
        `no open flow ${cursor} in ${project}; list flows with ${PLATFORM_SLUG} workflow cursors --project ${project}`,
      )
    if (selected.session_id !== session)
      throw new Error(
        `flow ${cursor} is held by session ${selected.session_id ?? '(none)'}; run the command in the owner session`,
      )
    return selected
  }
  const keyless = rows.filter(({ workflow_key }) => !workflow_key)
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

type Target = Awaited<ReturnType<typeof flowProjectClient>>

function openWorkRefusal(
  kind: 'flow' | 'cursor',
  key: string,
  project: string,
  number: number,
  workflow: string | undefined,
  owner: string | null,
  changeId?: string,
) {
  const handle = workflowCursorReference(number, project).cli
  const command = workflow
    ? `${PLATFORM_SLUG} workflow step ${workflow}${handle}`
    : `${PLATFORM_SLUG} change show ${changeId}`
  return new Error(
    `task ${key} already has open ${kind} ${number} (workflow ${workflow ?? 'unpinned'}, session ${owner ?? '(none)'}); run ${command}`,
  )
}

async function refuseOpenFlow(target: Target, key: string, selected: Flow) {
  const { client, destination, project } = target
  const projectId = project.recordId
  let after: string | undefined
  do {
    const page = await client.listLifecycleChanges(
      { projectId, taskKey: key, open: true, after },
      destination,
    )
    const other = page.items.find(({ id, number }) => id !== selected.record_id && number !== null)
    if (other) {
      const row = await client.getLifecycleChange(other.id, destination)
      const workflow = row.workflowVersionId ? await flowWorkflow(target, key, other.id) : undefined
      throw openWorkRefusal(
        'flow',
        key,
        project.name,
        other.number!,
        workflow,
        other.ownerSession,
        other.id,
      )
    }
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
}

async function flowWorkflow({ client, project, destination }: Target, key: string, id: string) {
  let after: string | undefined
  do {
    const page = await client.listLifecycleFlows(
      { projectId: project.recordId, taskKeys: [key], after },
      destination,
    )
    const matching = page.items.find((row) => row.id === id)
    if (matching) return matching.workflow.slug
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
}

async function followClaim(input: Assignment, session: string, cursor: number) {
  try {
    await followTaskCursorClaim({
      project: input.project,
      taskKey: input.key,
      session,
      verb: 'compose',
      database: input.database,
    })
    return null
  } catch (error) {
    const handle = workflowCursorReference(cursor, input.project).cli
    const detail = error instanceof Error ? error.message : String(error)
    return `warning: flow ${cursor} has task ${input.key} but its claim could not be taken: ${detail}; run ${PLATFORM_SLUG} workflow task ${input.key}${handle} to retake it`
  }
}

export async function assignFlowTask(input: Assignment) {
  const { session, project, key, database, kind } = input
  if (!session)
    throw new Error('workflow task needs a session; run it in the session that holds the flow')
  const row = await selectFlow(input, session)
  const task = await requireActiveTask(input)
  const alreadyAssigned = row.workflow_key === key
  if (row.workflow_key && !alreadyAssigned)
    throw new Error(
      `flow ${row.id} already has task ${row.workflow_key}; choose a flow without a task`,
    )
  const target = await flowProjectClient(project, database)
  await refuseOpenFlow(target, key, row)
  const cursor = await openLegacyCursorForTask(database, task.record_id)
  if (cursor)
    throw openWorkRefusal(
      'cursor',
      key,
      project,
      cursor.id,
      cursor.workflow_slug,
      cursor.session_id,
    )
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
    warning: await followClaim(input, session, row.id),
  }
}
