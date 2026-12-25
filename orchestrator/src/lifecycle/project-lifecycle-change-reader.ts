// concern: reading one project's complete hosted lifecycle change inventory

import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import type { Project } from '../project/project-read.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'
import { type LifecycleService, lifecycleService } from './lifecycle-service.ts'

type Destination = Parameters<LifecycleService['resources']>[1]

export async function projectLifecycleChanges(
  service: LifecycleService,
  projectId: string,
  destination: Destination,
): Promise<LifecycleChangeRecord[]> {
  const changes: LifecycleChangeRecord[] = []
  let after: string | undefined
  do {
    const page = await service.list({ projectId, after }, destination)
    changes.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after)
  return changes
}

/** Read the orphan-adoption inventory and answer whether it contains one change id. */
export async function projectLifecycleChangeRecorded(
  project: Project,
  changeId: string,
): Promise<boolean> {
  const client = recordApiClient()
  const destination = {
    destinationSpaceId: await requireProjectRecordDestination(
      project.name,
      project.settings,
      client,
    ),
  }
  const changes = await projectLifecycleChanges(
    lifecycleService(client),
    project.recordId,
    destination,
  )
  return changes.some((change) => change.id === changeId)
}
