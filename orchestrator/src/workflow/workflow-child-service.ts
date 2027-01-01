// concern: workflow child service
/** Owns lazy epic-child queuing and inherited cursor composition. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { BOARD_CLAIM_DEFAULT_MS } from '../board/board-claim-policy.ts'
import { boardClaimTake, boardQueuedClaimClose } from '../board/board-operations.ts'
import { db } from '../database/db.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { refuseLegacyFlowDefinition } from './flow-kind-steps.ts'
import { readProjectTaskList } from './project-task-list.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { epicWaitsForChildren, listedWork } from './work-phase.ts'
import {
  childAncestorKeys,
  gatherChildTaskFacts,
  liveChildClaims,
  nearestOpenEpicCursor,
} from './workflow-child-facts.ts'
import {
  childEligibility,
  childQueueState,
  selectChildToStart,
  sessionWorksUnderEpic,
} from './workflow-child-queue.ts'
import { composeNumberedFlow, projectTrialsFlows } from './workflow-compose-flow.ts'
import { insertWorkflowCursor, type ListWorkflowNotesPort } from './workflow-cursor-compose.ts'
import {
  workflowCursorComposeCommand,
  workflowDefaultModeComposeCommand,
} from './workflow-cursor-format.ts'
import { resolveCompositionLiveAutonomy } from './workflow-cursor-live-autonomy.ts'
import { abandonCursorAfterClaimFailure } from './workflow-cursor-mutation.ts'
import {
  cliWorkflowCursorContext,
  resolveWorkflowCursorContext,
  type SelectableCursorRow,
  selectWorkflowCommandCursor,
} from './workflow-cursor-selection.ts'
import { type ClosedStep, closedStepsFromTrail } from './workflow-cursor-trail.ts'
import type { HubTaskReference } from './workflow-task-reference.ts'
import { descendantTaskKeys } from './workflow-task-tree.ts'
import { composeWorkflow } from './workflows.ts'

type StartChildClaimContext = Parameters<typeof boardClaimTake>[1]
type StartChildClaimInput = Parameters<typeof boardClaimTake>[0]
export type WorkflowChildServicePorts = {
  listNotes?: ListWorkflowNotesPort
  takeTaskClaim?: (
    input: StartChildClaimInput,
    context: StartChildClaimContext,
  ) => ReturnType<typeof boardClaimTake>
}

async function nearestAncestorFlow(
  key: string,
  tasks: readonly HubTaskReference[],
  database: Database,
) {
  const byKey = new Map(tasks.map((task) => [task.key, task]))
  const store = taskFlowReadStore(database)
  for (const ancestor of childAncestorKeys(key, tasks)) {
    const recordId = byKey.get(ancestor)?.record_id
    if (!recordId) continue
    const flow = await store.flowForTask(recordId)
    if (flow) return flow.record_id
  }
  return null
}

async function inheritedStart(
  child: string,
  tasks: readonly HubTaskReference[],
  database: Database,
  steps: readonly { slug: string }[],
) {
  const parentFlowRecordId = await nearestAncestorFlow(child, tasks, database)
  if (!parentFlowRecordId) throw new Error(`${child} has no ancestor workflow flow to inherit`)
  const parentFlow = await taskFlowReadStore(database).flowState(parentFlowRecordId)
  const parentStage = parentFlow?.open_stage_cursor_record_id
    ? await taskFlowReadStore(database).stageByRecordId(parentFlow.open_stage_cursor_record_id)
    : null
  if (!parentStage) throw new Error(`${child}'s ancestor flow has no stage to inherit`)
  return {
    parentFlowRecordId,
    ...inheritClosedSteps(parentStage.id, closedStepsFromTrail(parentStage.closed), steps),
  }
}

export function inheritClosedSteps(
  parentCursor: number,
  parentClosed: readonly ClosedStep[],
  childSteps: readonly { slug: string }[],
) {
  const startOrdinal = childSteps.findIndex(({ slug }) => slug === 'start')
  if (startOrdinal < 0) throw new Error('plan-task has no start step')
  const required = childSteps.slice(0, startOrdinal)
  const parentBySlug = new Map(parentClosed.map((step) => [step.slug, step]))
  const missing = required.filter(({ slug }) => !parentBySlug.has(slug)).map(({ slug }) => slug)
  if (missing.length)
    throw new Error(
      `cursor ${parentCursor} is missing inherited plan-task steps: ${missing.join(', ')}`,
    )
  const closed = required.map(({ slug }, index) => {
    const step = parentBySlug.get(slug)!
    return {
      ...step,
      n: index + 1,
      note: `inherited from cursor ${parentCursor} step ${step.slug}: ${step.note}`,
    }
  })
  return { startOrdinal, closed }
}

export async function queueWorkflowChild(
  input: {
    project: string
    child: string
    session: string
    callerSession: string
    off: boolean
  },
  database: Database = db(),
) {
  const tasks = await readProjectTaskList(input.project)
  const ancestors = childAncestorKeys(input.child, tasks)
  if (!ancestors.length) throw new Error(`${input.child} is not a child task`)
  const epicCursor = await nearestOpenEpicCursor(
    database,
    input.project,
    ancestors,
    input.callerSession,
  )
  if (!epicCursor)
    throw new Error(
      `${input.child} has no ancestor with an open epic plan-task cursor; compose the nearest ancestor epic cursor with ${workflowDefaultModeComposeCommand('plan-task', input.project, { key: ancestors[0]! })}`,
    )
  const root = epicCursor.workflow_key
  const claims = await liveChildClaims(database, input.project)
  const descendants = descendantTaskKeys(
    root,
    tasks.map((task) => ({ key: task.key, parentKey: task.parent_key ?? null })),
  )
  if (
    !sessionWorksUnderEpic(
      claims,
      input.callerSession,
      descendants,
      epicCursor.session_id === input.callerSession,
    )
  )
    throw new Error(
      `calling session ${input.callerSession} does not hold epic ${root} or a queued child under it; cursor ${epicCursor.id} is owned by session ${epicCursor.session_id}; compose the epic cursor with ${workflowCursorComposeCommand(epicCursor)}`,
    )
  if (input.off) {
    const closed = await boardQueuedClaimClose(
      { project: input.project, key: input.child, session: input.session, reason: 'released' },
      Date.now(),
      database,
    )
    if (closed.closed === 0)
      throw new Error(
        `queued claim for ${input.child} held by session ${input.session} was not released; verify the session and retry workflow queue --off`,
      )
    return { action: closed.reason ?? 'none', child: input.child, released: closed.closed }
  }
  const facts = await gatherChildTaskFacts(database, input.project, tasks, claims)
  const state = childQueueState(root, input.session, facts, isFlowCursor(epicCursor))
  const eligibility = childEligibility(state, facts, input.child)
  if (eligibility.action === 'refuse') throw new Error(eligibility.message)
  const claim = await boardClaimTake(
    {
      project: input.project,
      subject: `queued-task:${input.child}`,
      durationMs: BOARD_CLAIM_DEFAULT_MS,
    },
    {
      database,
      taskCursorAuthority: { mode: 'queue-take', session: input.session },
    },
  )
  return { action: claim.action, child: input.child, session: input.session }
}

export async function startWorkflowChild(
  input: { project: string; cursor: number; task?: string; callerSession: string },
  checkOwner: (project: string) => Promise<void>,
  database: Database = db(),
  ports: WorkflowChildServicePorts = {},
) {
  const epic = (await selectWorkflowCommandCursor(
    { project: input.project },
    input.cursor,
    { session: input.callerSession },
    database,
    checkOwner,
  ))!
  if (!epicWaitsForChildren(listedWork(epic)))
    throw new Error(`cursor ${input.cursor} is not an epic cursor at start`)
  const tasks = await readProjectTaskList(input.project)
  const claims = await liveChildClaims(database, input.project)
  const facts = await gatherChildTaskFacts(database, input.project, tasks, claims)
  if (!facts.some((task) => task.parentKey === epic.workflow_key))
    throw new Error(`cursor ${input.cursor} is not an epic cursor`)
  const descendants = descendantTaskKeys(epic.workflow_key, facts)
  if (
    !sessionWorksUnderEpic(
      claims,
      input.callerSession,
      descendants,
      epic.session_id === input.callerSession,
    )
  )
    throw new Error(
      `calling session ${input.callerSession} does not hold epic ${epic.workflow_key} or a queued child under it; cursor ${epic.id} is owned by session ${epic.session_id}; compose the epic cursor with ${workflowCursorComposeCommand(epic)}`,
    )
  const state = childQueueState(epic.workflow_key, input.callerSession, facts, isFlowCursor(epic))
  const selected = selectChildToStart(state, facts, input.task)
  if (selected.action === 'refuse') throw new Error(selected.message)
  const child = tasks.find(({ key }) => key === selected.task.key)!
  const { row, context, lineage } = await composeChild(
    child,
    epic,
    tasks,
    input.callerSession,
    database,
    ports,
  )
  try {
    await (ports.takeTaskClaim ?? boardClaimTake)(
      { project: input.project, subject: `task:${child.key}` },
      {
        database,
        taskCursorAuthority: { mode: 'start-child', session: input.callerSession },
      },
    )
  } catch (error) {
    await abandonCursorAfterClaimFailure(row, context, database, error)
  }
  await boardQueuedClaimClose(
    {
      project: input.project,
      key: child.key,
      session: input.callerSession,
      reason: 'started',
    },
    Date.now(),
    database,
  )
  return {
    child: child.key,
    cursor: { id: row.id, n: row.ordinal + 1, slug: row.step_slug },
    ...lineage,
  }
}

async function composeChild(
  child: HubTaskReference,
  epic: SelectableCursorRow,
  tasks: readonly HubTaskReference[],
  session: string,
  database: Database,
  ports: WorkflowChildServicePorts,
) {
  const project = epic.project
  const args = { key: child.key }
  const context = await resolveWorkflowCursorContext(project, args, {
    ...cliWorkflowCursorContext(),
    session,
  })
  if (isFlowCursor(epic) || projectTrialsFlows(project, database)) {
    const parent = await nearestOpenEpicCursor(
      database,
      project,
      childAncestorKeys(child.key, tasks),
      session,
    )
    if (!parent) throw new Error(`${child.key} has no open ancestor epic cursor`)
    const kind = tasks.some(({ parent_key }) => parent_key === child.key) ? 'epic' : 'feature'
    const slug = isFlowCursor(epic) ? epic.workflow_slug : 'work'
    const live = await resolveCompositionLiveAutonomy(
      { slug, project, mode: kind, args, context },
      database,
    )
    const composition = composeWorkflow(slug, project, kind, args, database, {}, live.resolution)
    if (!projectTrialsFlows(project, database)) refuseLegacyFlowDefinition(composition, false)
    const parentWork = listedWork(parent)
    const { row } = await composeNumberedFlow(
      composition,
      args,
      context,
      database,
      async () => {},
      {
        number: parent.id,
        closed: closedStepsFromTrail(parent.closed),
        legacy: !parentWork.flow && epicWaitsForChildren(parentWork) ? 'epic' : undefined,
      },
    )
    return {
      row,
      context,
      lineage: {
        kind,
        parentFlowRecordId: null,
        parentEpic: { key: parent.workflow_key, number: parent.id },
        note: `Epic ${parent.workflow_key}, flow ${parent.id}. Open a defect with ${PLATFORM_SLUG} workflow compose ${slug} --mode fix --arg key=${child.key}.`,
      },
    }
  }

  const slug = 'plan-task'
  const mode = epic.mode_slug
  const composition = composeWorkflow(slug, project, mode, args, database)
  const inheritance = await inheritedStart(child.key, tasks, database, composition.steps)
  const live = await resolveCompositionLiveAutonomy(
    { slug, project, mode, args, context },
    database,
  )
  const row = await insertWorkflowCursor(
    composition,
    context,
    database,
    live.resolution,
    undefined,
    false,
    {
      parentFlowRecordId: inheritance.parentFlowRecordId,
      activeOrdinal: inheritance.startOrdinal,
      activeSlug: 'start',
      closedStepNotes: inheritance.closed,
    },
    ports.listNotes,
  )
  return { row, context, lineage: { parentFlowRecordId: inheritance.parentFlowRecordId } }
}
