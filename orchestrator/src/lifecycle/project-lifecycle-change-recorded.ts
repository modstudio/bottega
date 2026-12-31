// concern: bounded lifecycle change ownership lookup

import type { Project } from '../project/project-read.ts'
import { lifecycleProjectClient } from '../record/lifecycle-client-selection.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import { LIFECYCLE_CHANGE_NOT_FOUND } from '../record/record-lifecycle-refusal.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'

type Destination = Parameters<LifecycleService['get']>[1]
type ChangeReader = Pick<LifecycleService, 'get'>

const absentLifecycleChange = (error: unknown): boolean =>
  error instanceof RecordApiRequestError &&
  error.status === 404 &&
  error.message === LIFECYCLE_CHANGE_NOT_FOUND

/** Read one lifecycle change and verify that it belongs to the project being swept. */
export async function projectLifecycleChangeRecorded(
  project: Project,
  changeId: string,
  dependencies?: { service: ChangeReader; destination: Destination },
): Promise<boolean> {
  const { service, destination } = dependencies ?? (await projectChangeReader(project))
  try {
    const change = await service.get(changeId, destination)
    if (change.projectId !== project.recordId)
      throw new Error(
        `lifecycle change ${changeId} belongs to project ${change.projectId}, not ${project.recordId}`,
      )
    return true
  } catch (error) {
    if (absentLifecycleChange(error)) return false
    throw error
  }
}

async function projectChangeReader(project: Project) {
  const { client, destination } = await lifecycleProjectClient(project)
  return { service: lifecycleService(client), destination }
}
