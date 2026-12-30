// concern: bounded hosted lifecycle change ownership lookup

import type { Project } from '../project/project-read.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { LIFECYCLE_CHANGE_NOT_FOUND } from '../record/record-lifecycle-refusal.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'

type Destination = Parameters<LifecycleService['get']>[1]
type ChangeReader = Pick<LifecycleService, 'get'>

const absentLifecycleChange = (error: unknown): boolean =>
  error instanceof RecordApiRequestError &&
  error.status === 404 &&
  error.message === LIFECYCLE_CHANGE_NOT_FOUND

/** Read one hosted change and verify that it belongs to the project being swept. */
export async function projectLifecycleChangeRecorded(
  project: Project,
  changeId: string,
  dependencies?: { service: ChangeReader; destination: Destination },
): Promise<boolean> {
  const client = dependencies ? null : recordApiClient()
  const service = dependencies?.service ?? lifecycleService(client!)
  const destination =
    dependencies?.destination ??
    ({
      destinationSpaceId: await requireProjectRecordDestination(
        project.name,
        project.settings,
        client!,
      ),
    } satisfies Destination)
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
