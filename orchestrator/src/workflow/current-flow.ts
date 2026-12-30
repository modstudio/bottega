// concern: current workflow facts
/** Reads the current cursor-backed facts used by admission and lifecycle checks. */

import type { Database } from 'bun:sqlite'
import { openQuestionStages } from '../question-store/question-store-read.ts'
import { hostedRecordOwnsHostedTables } from '../record/record-write-authority.ts'
import { localOpenStageExists, taskFlowReadStore } from './task-flow-store.ts'

/** Open session flows in hosted member spaces (or one explicit space), in number order within each space. */
export function openSessionFlowsInMemberSpaces(
  database: Database,
  session: string,
  spaceId?: string,
) {
  return openQuestionStages(database, session, spaceId)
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
}

export type ShipTaskFlow = {
  id: number
  step_slug: string
  workflow_slug: string
  project: string
  args: string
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
  }
}

/** Open session flows in registered project destinations, ordered by update time then number. */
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
  return (await taskFlowReadStore(database, client).listOpenStages({ project })).map(listedFlow)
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

export async function flowClosedStepsAndArguments(database: Database, recordId: string) {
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
