// concern: lifecycle command space
/** Resolves typed command owners before lifecycle operations take leases or perform maintenance. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { requestedSpace } from '../../../shared/command-space.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { requireRequestedRecordSpace } from '../../../shared/record-write-space.ts'
import { type Project, projectForTaskKey, projects } from '../project/projects.ts'
import {
  LOCAL_LIFECYCLE_DESTINATION,
  selectLifecycleClient,
} from '../record/lifecycle-client-selection.ts'
import { RecordApiRequestError } from '../record/record-api-client.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { commandSpaceIdentity, explicitCommandSpace } from '../record/record-command-space.ts'

export async function checkedChangeProject(owner: () => Project | null) {
  const space = requestedSpace()
  if (space === undefined) return
  refuseLocalSpace()
  const project = owner()
  if (!project)
    throw new Error(`cannot resolve the owning project; inspect ${PLATFORM_SLUG} project list`)
  const selected = await explicitCommandSpace(project, space)
  return { name: project.name, id: project.recordId, destinationSpaceId: selected!.spaceId }
}

export function checkedChangeTaskProject(key: string) {
  return checkedChangeProject(() => projectForTaskKey(key.toUpperCase(), projects()))
}

export function refuseLocalSpace() {
  if (requestedSpace() !== undefined && selectLifecycleClient().local)
    throw new Error('a typed --space requires a hosted record; retry without --space')
}

export async function checkChangeSelection(verb: 'close' | 'reconcile', selector?: string) {
  const space = requestedSpace()
  if (space === undefined) return
  if (!selector)
    throw new Error(`change ${verb} covers this machine; name a change or leave --space out`)
  if (verb === 'close' || !hasRecordIdShape(selector)) {
    await checkedChangeTaskProject(selector)
    return
  }

  await resolveChangeById(selector)
}

function readChangeById(
  client: Pick<RecordLifecycleClient, 'getLifecycleChange'>,
  selector: string,
  destinationSpaceId: string,
) {
  return client.getLifecycleChange(selector, { destinationSpaceId }).catch((cause: unknown) => {
    if (cause instanceof RecordApiRequestError && cause.status === 404) return null
    throw cause
  })
}

export async function resolveChangeById(selector: string) {
  const { local, client } = selectLifecycleClient()
  const space = requestedSpace()
  if (local) {
    refuseLocalSpace()
    const change = await readChangeById(
      client,
      selector,
      LOCAL_LIFECYCLE_DESTINATION.destinationSpaceId,
    )
    if (change) return { change, destination: LOCAL_LIFECYCLE_DESTINATION }
  } else {
    const { memberships } = await commandSpaceIdentity()
    if (space !== undefined) requireRequestedRecordSpace(space, memberships)
    for (const { spaceId } of memberships) {
      const hostedChange = await readChangeById(client, selector, spaceId)
      if (!hostedChange) continue
      if (space !== undefined)
        requireRequestedRecordSpace(space, memberships, { kind: 'space', value: spaceId })
      return { change: hostedChange, destination: { destinationSpaceId: spaceId } }
    }
  }
  throw new Error(
    `no change ${selector} in the readable spaces; use ${PLATFORM_SLUG} change show <task-key> to verify its id`,
  )
}
