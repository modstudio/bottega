// concern: branch disposal hosted change evidence
/** Reads bounded hosted lifecycle pages to identify a change-minted branch. */

import type { Project } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { requireProjectRecordDestination } from '../record/record-project-destination-client.ts'

type Client = Pick<RecordApiClient, 'whoami' | 'listLifecycleChanges' | 'listLifecycleResources'>

export type HostedChangeBranchDependencies = {
  client?: Client
  destination?: typeof requireProjectRecordDestination
}

export async function hostedChangeBranchMinted(
  input: { project: Project; taskKey: string; branch: string },
  dependencies: HostedChangeBranchDependencies = {},
): Promise<boolean> {
  const client = dependencies.client ?? recordApiClient()
  const destination = {
    destinationSpaceId: await (dependencies.destination ?? requireProjectRecordDestination)(
      input.project.name,
      input.project.settings,
      client,
    ),
  }
  let changeCursor: string | undefined
  do {
    const changes = await client.listLifecycleChanges(
      { projectId: input.project.recordId, taskKey: input.taskKey, after: changeCursor },
      destination,
    )
    for (const change of changes.items) {
      let resourceCursor: string | undefined
      do {
        const resources = await client.listLifecycleResources(
          { changeId: change.id, after: resourceCursor },
          destination,
        )
        if (
          resources.items.some(
            (resource) =>
              resource.kind === 'tree' &&
              resource.branch === input.branch &&
              resource.machine === machineId(),
          )
        )
          return true
        resourceCursor = resources.nextCursor ?? undefined
      } while (resourceCursor)
    }
    changeCursor = changes.nextCursor ?? undefined
  } while (changeCursor)
  return false
}
