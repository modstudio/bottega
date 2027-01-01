// concern: current workflow facts
/** Reads the current cursor-backed facts used by admission and lifecycle checks. */

import type { Database } from 'bun:sqlite'
import { projects } from '../project/project-read.ts'
import { trialsFlows } from '../project/project-settings.ts'
import { questionStore } from '../question-store/question-store.ts'
import { openQuestionStages } from '../question-store/question-store-read.ts'
import { TASK_FLOW_OPEN_STAGE_STATES } from '../record/record-task-flow-contract.ts'
import { hostedRecordOwnsHostedTables } from '../record/record-write-authority.ts'
import { flowClosedSteps } from './flow-cursor-row.ts'
import { localOpenStageExists, taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowOpenSessionStageRow } from './task-flow-store-types.ts'
import { findPinnedStepCatalogue, findPinnedWorkflow } from './workflow-pinned-versions.ts'

/** Open session flows in hosted member spaces (or one explicit space), in number order within each space. */
export async function openSessionFlowsInMemberSpaces(
  database: Database,
  session: string,
  spaceId?: string,
) {
  const questions = questionStore(database, spaceId)
  const spaces = await questions.memberSpaceIds?.()
  if (!spaces) return openSessionFlowsInSpace(database, session, questions, [])
  return (
    await Promise.all(
      spaces.map((id) =>
        openSessionFlowsInSpace(database, session, questionStore(database, id), [id]),
      ),
    )
  ).flat()
}

async function openSessionFlowsInSpace(
  database: Database,
  session: string,
  questions: ReturnType<typeof questionStore>,
  spaceIds: readonly string[],
): Promise<TaskFlowOpenSessionStageRow[]> {
  const [cursors, flows] = await Promise.all([
    openQuestionStages(database, session, undefined, questions),
    taskFlowReadStore(database).listOpenMemberFlows(session, spaceIds),
  ])
  if (flows.length === 0) return cursors
  const byRecordId = new Map(cursors.map((row) => [row.record_id, row]))
  for (const row of flows) {
    const questionId = byRecordId.get(row.record_id)?.open_question_record_id ?? null
    byRecordId.set(row.record_id, {
      ...memberFlowRow(row, database),
      open_question_record_id: questionId,
    })
  }
  return [...byRecordId.values()].sort((left, right) => left.number - right.number)
}

function memberFlowRow(row: ListedStage, database: Database): TaskFlowOpenSessionStageRow {
  const catalogue = findPinnedStepCatalogue(row.catalogue_version_record_id, database)
  const workflow = findPinnedWorkflow(row.workflow_version_record_id, database)
  return {
    ...row,
    number: row.id,
    step_actions:
      catalogue?.definition.steps.find(({ slug }) => slug === row.step_slug)?.actions ?? [],
    pinned_definition_missing: !workflow || !catalogue,
    open_question_record_id: null,
  }
}

type FlowStore = ReturnType<typeof taskFlowReadStore>
type ListedStage = Awaited<ReturnType<FlowStore['listOpenStages']>>[number]

export type ListedFlow = {
  record_id: string
  number: number
  project: string
  workflow_slug: string
  workflow_key: string
  step_slug: string
  state: ListedStage['state']
  session_id: string | null
  updated_at: string
  question_number: number | null
  listed_flow?: ListedStage['listed_flow']
  flow?: true
}

export type ShipTaskFlow = {
  id: number
  step_slug: string
  workflow_slug: string
  project: string
  args: string
  listed_flow?: ListedStage['listed_flow']
}

function listedFlow(row: ListedStage): ListedFlow {
  return {
    record_id: row.record_id,
    number: row.id,
    project: row.project,
    workflow_slug: row.workflow_slug,
    workflow_key: row.workflow_key,
    step_slug: row.step_slug,
    state: row.state,
    session_id: row.session_id,
    updated_at: row.updated_at,
    question_number: row.question_number,
    ...(row.listed_flow ? { flow: true as const, listed_flow: row.listed_flow } : {}),
  }
}

/** Admission keeps the cursor read and adds flow reads only for registered trials. */
export async function openSessionTrialWorkflows(database: Database, session: string) {
  const store = taskFlowReadStore(database)
  const cursors = await store.listOpenCursorStages({ sessionId: session })
  const trialProjects = projects(undefined, database).filter(({ settings }) =>
    trialsFlows(settings),
  )
  const flows = await Promise.all(
    trialProjects.map(async ({ name }) =>
      (await store.listOpenStages({ sessionId: session, project: name })).filter(
        ({ listed_flow }) => listed_flow,
      ),
    ),
  )
  return [...cursors, ...flows.flat()].map(listedFlow)
}

export async function openSessionFlowsInRegisteredProjects(
  database: Database,
  session: string,
  project?: string,
): Promise<ListedFlow[]> {
  return (await taskFlowReadStore(database).listOpenStages({ sessionId: session, project })).map(
    listedFlow,
  )
}

/** Open flows in the project's registered destination, ordered by update time then number. */
export async function openProjectFlows(
  database: Database,
  project: string,
  client?: Parameters<typeof taskFlowReadStore>[1],
): Promise<ListedFlow[]> {
  return (await openProjectFlowRows(database, project, client)).map(listedFlow)
}

/** Open rows with their lifecycle identities for commands that act on a flow. */
export function openProjectFlowRows(
  database: Database,
  project: string,
  client?: Parameters<typeof taskFlowReadStore>[1],
  workflowKeys?: readonly string[],
) {
  const store = taskFlowReadStore(database, client)
  return workflowKeys
    ? store.listStages({ project, workflowKeys, states: TASK_FLOW_OPEN_STAGE_STATES })
    : store.listOpenStages({ project })
}

export async function keylessSessionFlows(database: Database, session: string, spaceId?: string) {
  return (await openSessionFlowsInMemberSpaces(database, session, spaceId)).filter(
    (flow) => !flow.workflow_key,
  )
}

export function keylessFlowsForSweep(database: Database, project: string | null) {
  return taskFlowReadStore(database).keylessSessionCursors(project)
}

export function localOpenFlowExists(
  database: Database,
  project: string,
  key: string,
  session: string,
) {
  // The hosted board store evaluates its own bindings in the record transaction.
  if (hostedRecordOwnsHostedTables(database)) return false
  return localOpenStageExists(database, project, key, session)
}

export async function flowClosedStepsAndArguments(
  database: Database,
  recordId: string,
  flow?: ListedStage['listed_flow'],
) {
  if (flow)
    return {
      closed: flowClosedSteps(flow.attempts),
      args: JSON.stringify(flow.change.arguments),
    }
  const stage = await taskFlowReadStore(database).stageByRecordId(recordId)
  return stage ? { closed: stage.closed, args: stage.args } : null
}

/** Open ship-task flows for one session, project and branch, ordered by cursor number. */
export function openShipTaskFlowsForBranch(
  database: Database,
  session: string,
  project: string,
  branch: string,
): Promise<ShipTaskFlow[]> {
  return taskFlowReadStore(database).closeOutShipTaskStage(session, project, branch)
}
