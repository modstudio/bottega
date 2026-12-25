// concern: workflow-lifecycle-attempt-adapter
/** Binds workflow lifecycle attempt measurement to the hosted record. */

import type { Database } from 'bun:sqlite'
import { tryWriteContention } from '../database/db.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { projectByName } from '../project/project-read.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import type { WorkflowLifecycleAttemptPorts } from './workflow-lifecycle-attempt.ts'

export function productionWorkflowLifecycleAttemptPorts(
  projectName: string,
  database: Database,
  client?: RecordApiClient,
): WorkflowLifecycleAttemptPorts {
  let resolved:
    | Promise<{
        destination: { destinationSpaceId: string }
        service: ReturnType<typeof lifecycleService>
      }>
    | undefined
  const binding = () =>
    (resolved ??= (async () => {
      const project = projectByName(projectName, database)
      if (!project) throw new Error(`project ${projectName} is not registered`)
      const recordClient = client ?? recordApiClient()
      const destination = {
        destinationSpaceId: await requireProjectRecordDestination(
          project.name,
          project.settings,
          recordClient,
        ),
      }
      return { destination, service: lifecycleService(recordClient) }
    })())
  return {
    getChange: async (id) => {
      const { destination, service } = await binding()
      return service.get(id, destination)
    },
    attempts: async (changeId) => {
      const { destination, service } = await binding()
      return service.attempts({ changeId }, destination)
    },
    write: async (attempt) => {
      const { destination, service } = await binding()
      const { changeId, ...write } = attempt
      return service.writeAttempt(changeId, { ...write, status: 'done' }, destination)
    },
    recordFailure: (changeId, cause) =>
      tryWriteContention({
        resourceKind: 'store',
        resourceKey: `lifecycle-attempt:${changeId}`,
        eventKind: 'refusal',
        cause,
      }),
  }
}
