// concern: task-flow write destination
import type { Database } from 'bun:sqlite'
import { projectByName } from '../project/project-read.ts'
import { type FlowCursorRow, isFlowCursor } from '../workflow/flow-cursor-row.ts'
import type { TaskFlowStageCursorRow } from '../workflow/task-flow-store-types.ts'
import { recordApiClient } from './record-api-client.ts'
import type { RecordWriteDestination } from './record-api-client-paths.ts'
import type { RecordTaskFlowClient } from './record-api-client-task-flow.ts'
import { requireProjectRecordDestination } from './record-project-destination-client.ts'

export type TaskFlowWriteTarget = {
  projectName: string
  database: Database
  flow?: FlowCursorRow
  destination?: Promise<RecordWriteDestination>
}

export const taskFlowWriteTarget = (
  row: string | TaskFlowStageCursorRow,
  database: Database,
): TaskFlowWriteTarget => ({
  projectName: typeof row === 'string' ? row : row.project,
  database,
  ...(typeof row !== 'string' && isFlowCursor(row) ? { flow: row } : {}),
})

export function resolveTaskFlowDestination(
  target: TaskFlowWriteTarget,
  client: RecordTaskFlowClient = recordApiClient(),
): Promise<RecordWriteDestination> {
  if (!target.destination) {
    const project = projectByName(target.projectName, target.database)
    if (!project)
      throw new Error(`project ${target.projectName} is not registered; register it, then retry`)
    const identityClient = client.whoami
      ? { whoami: client.whoami.bind(client) }
      : recordApiClient()
    target.destination = requireProjectRecordDestination(
      project.name,
      project.settings,
      identityClient,
    ).then((destinationSpaceId) => ({ destinationSpaceId }))
  }
  return target.destination
}
